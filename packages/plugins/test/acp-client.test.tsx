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
const { AcpComposerStatus } = await import('../src/acp/client/composer-status.tsx')
const { AcpProviderDetailSection } = await import('../src/acp/client/provider-detail-section.tsx')
const { isAcpExternalExecution, parseAcpInspectOutput } = await import('../src/acp/client/execution-models.ts')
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

describe('builtin:acp Web UI & bundle checks', () => {
  afterEach(() => {
    resetHappyDom()
  })

  test('builds standalone plugin client bundle cleanly with @helmx/plugin-build (CSS policy + containment) and verifies active-tray & turn-trace-slot are removed', async () => {
    assert.equal(existsSync(resolve(ACP_CLIENT_DIR, 'active-tray.tsx')), false, 'active-tray.tsx must be deleted')
    assert.equal(existsSync(resolve(ACP_CLIENT_DIR, 'turn-trace-slot.tsx')), false, 'turn-trace-slot.tsx must be deleted')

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
          'composer-status.tsx',
          'provider-detail-section.tsx',
        ],
      })
      assert.equal(Object.keys(built.manifest.modules).length, 5)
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

  test('AcpAgentsScreen wires AcpExecutionDrawer via useScreenDrawer({ param: "inspect" }) with zero window.history calls', async () => {
    let paramsState: Record<string, string> = { inspect: 'acp_exec_hash_1' }
    const setParamsCalls: Array<{ patch: Record<string, string | undefined>; opts?: unknown }> = []
    let inspectCalls = 0
    const harness = createAcpUiHarness({
      locale: 'zh-CN',
      docs: {
        [`${ACP_PLUGIN_ID}/${ACP_AGENTS_DOC}`]: {
          version: 1,
          agents: [
            {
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
              selectedModels: [{ id: 'gemini-3-pro' }],
            },
          ],
        },
        [`${ACP_PLUGIN_ID}/${ACP_STATUS_DOC}`]: { byAgent: {} },
      },
      onAction: async (actionId, input) => {
        if (actionId === 'inspect') {
          inspectCalls += 1
          assert.deepEqual(input, { executionId: 'acp_exec_hash_1' })
          return {
            executionId: 'acp_exec_hash_1',
            agentId: 'agy',
            nodeId: 'local',
            cwd: '/srv/repo',
            model: 'gemini-3-pro',
            status: 'completed',
            toolCalls: [{ toolCallId: 'tc_h1', title: 'read', status: 'completed' }],
            outputPreview: 'Inspected via URL hash param.',
            updatedAt: 1_760_000_000_000,
          }
        }
        return {}
      },
    })

    const mounted = mountUi(
      React.createElement(AcpAgentsScreen, {
        screenId: 'acp',
        params: paramsState,
        inlineDrawer: true,
        setParams: (patch: Record<string, string | undefined>, opts?: unknown) => {
          setParamsCalls.push({ patch, opts })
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
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      assert.equal(inspectCalls, 1)
      const text = mounted.container.textContent ?? ''
      assert.ok(text.includes('acp_exec_hash_1'))
      assert.ok(text.includes('Inspected via URL hash param.'))

      // Closing the execution drawer clears `?inspect` through setParams (single Hash Router)
      const closeBtn = [...mounted.container.querySelectorAll('button')].find(
        (b) => b.getAttribute('aria-label')?.includes('关闭') || b.getAttribute('aria-label')?.includes('Close'),
      )
      assert.ok(closeBtn !== undefined)
      await act(async () => {
        closeBtn.click()
      })
      assert.equal(paramsState['inspect'], undefined)
      assert.ok(setParamsCalls.some((c) => Object.hasOwn(c.patch, 'inspect') && c.patch['inspect'] === undefined))
    } finally {
      mounted.unmount()
    }
  })

  test('AcpComposerStatus (COMPOSER_STATUS_SLOT): Quiet Surface occupancy pill, tones, null when silent & healthy, hub_url_missing warning, and Popover with zero drawer', async () => {
    assert.deepEqual(
      resolveEffectiveAcpModel('tier/coding', [{ id: 'coding', model: 'acp/codex/o3' }]),
      { agentId: 'codex', modelId: 'o3', canonicalModel: 'acp/codex/o3' },
    )
    assert.equal(resolveEffectiveAcpModel('openai/gpt-4o', []), null)

    // Pure token/tone formatting helpers
    assert.equal(formatAcpContextTokens(0), '0')
    assert.equal(formatAcpContextTokens(850), '850')
    assert.equal(formatAcpContextTokens(24_500), '24.5k')
    assert.equal(formatAcpContextTokens(200_000), '200k')
    assert.equal(formatAcpContextTokens(1_000_000), '1M')
    assert.equal(formatAcpContextTokens(1_500_000), '1.5M')
    assert.equal(toneForAcpContextPercent(70), 'default')
    assert.equal(toneForAcpContextPercent(70.1), 'warn')
    assert.equal(toneForAcpContextPercent(90), 'warn')
    assert.equal(toneForAcpContextPercent(90.1), 'err')
    assert.deepEqual(
      resolveAcpContextPillDisplay({ used: 23_000, size: 1_000_000 }, 'mounted', 'MCP 未连通'),
      {
        text: '2.3%/1M',
        tone: 'default',
        isOccupancy: true,
        showMcpWarningDot: false,
        percent: 2.3,
        usedLabel: '23k',
        windowLabel: '1M',
      },
    )
    assert.deepEqual(
      resolveAcpContextPillDisplay({ used: 0, size: 1_000_000 }, 'mounted', 'MCP 未连通')?.text,
      '0.0%/1M',
    )
    assert.deepEqual(
      resolveAcpContextPillDisplay({ used: 24_500 }, 'mounted', 'MCP 未连通')?.text,
      '24.5k',
    )
    assert.equal(resolveAcpContextPillDisplay(null, 'mounted', 'MCP 未连通'), null)
    assert.equal(resolveAcpContextPillDisplay(null, 'unsupported', 'MCP 未连通'), null)
    assert.equal(
      resolveAcpContextOccupancy(
        null,
        null,
        {
          agentId: 'codex',
          agentName: 'Codex',
          nodeId: 'local',
          cwd: '/repo',
          mcpStatus: 'mounted',
          contextUsed: 23_000,
          contextSize: 1_000_000,
          updatedAt: 1,
        },
      )?.used,
      23_000,
    )

    // 1) Hides on LLM models
    const harnessLlm = createAcpUiHarness({
      locale: 'zh-CN',
      models: { models: [], modelTiers: [{ id: 'coding', model: 'acp/codex/o3', available: true }] },
    })
    const llmMount = mountUi(
      React.createElement(AcpComposerStatus, { effectiveModel: 'openai/gpt-4o' }),
      harnessLlm,
    )
    try {
      assert.ok(llmMount.container.querySelector('.acp-context-trigger') === null)
      assert.equal(llmMount.container.textContent, '')
    } finally {
      llmMount.unmount()
    }

    // 2) Returns null (zero noise!) on ACP models when no occupancy reported AND mcpStatus is healthy
    for (const mcpStatus of ['mounted', 'unsupported'] as const) {
      const silentHarness = createAcpUiHarness({
        locale: 'zh-CN',
        conversationId: 9,
        models: { models: [], modelTiers: [{ id: 'coding', model: 'acp/codex/o3', available: true }] },
        sessionDocs: {
          [`9:${ACP_RUNTIME_SESSION_DOC}`]: {
            agentId: 'codex',
            agentName: 'Codex',
            nodeId: 'local',
            cwd: '/srv/repo',
            processState: 'warm',
            mcpStatus,
            updatedAt: 1700000001000,
          },
        },
      })
      const silentMount = mountUi(
        React.createElement(AcpComposerStatus, {
          conversation: { id: 9, model: 'tier/coding' } as never,
          effectiveModel: 'tier/coding',
        }),
        silentHarness,
      )
      try {
        assert.ok(silentMount.container.querySelector('.acp-context-trigger') === null)
        assert.equal(silentMount.container.textContent, '')
      } finally {
        silentMount.unmount()
      }
    }

    // 3) Renders Quiet Surface 2.3%/1M pill (zero cpu icon, zero green dot, zero verbose text),
    //    >70% warn / >90% err tones, and 24.5k without window
    const toneCases: Array<{
      contextUsed: number
      contextSize?: number
      expectedText: string
      expectedClass?: string
    }> = [
      { contextUsed: 23_000, contextSize: 1_000_000, expectedText: '2.3%/1M' },
      { contextUsed: 750_000, contextSize: 1_000_000, expectedText: '75.0%/1M', expectedClass: 'helmx-toolbar-pill--warn' },
      { contextUsed: 950_000, contextSize: 1_000_000, expectedText: '95.0%/1M', expectedClass: 'helmx-toolbar-pill--err' },
      { contextUsed: 24_500, expectedText: '24.5k' },
    ]
    for (const tc of toneCases) {
      const harness = createAcpUiHarness({
        locale: 'zh-CN',
        conversationId: 10,
        models: { models: [], modelTiers: [{ id: 'coding', model: 'acp/codex/o3', available: true }] },
        sessionDocs: {
          [`10:${ACP_RUNTIME_SESSION_DOC}`]: {
            agentId: 'codex',
            agentName: 'Codex',
            nodeId: 'gpu-1',
            cwd: '/srv/repo',
            processState: 'warm',
            mcpStatus: 'mounted',
            contextUsed: tc.contextUsed,
            ...(tc.contextSize !== undefined ? { contextSize: tc.contextSize } : {}),
            updatedAt: 1700000001000,
          },
        },
      })
      const mounted = mountUi(
        React.createElement(AcpComposerStatus, {
          conversation: { id: 10, model: 'tier/coding' } as never,
          effectiveModel: 'tier/coding',
          inlinePopover: true,
        }),
        harness,
      )
      try {
        const trigger = mounted.container.querySelector<HTMLButtonElement>('.acp-context-trigger')
        assert.ok(trigger !== null)
        assert.ok(trigger.classList.contains('helmx-toolbar-pill'))
        if (tc.expectedClass) {
          assert.ok(trigger.classList.contains(tc.expectedClass), `expected ${tc.expectedClass}`)
        } else {
          assert.equal(trigger.classList.contains('helmx-toolbar-pill--warn'), false)
          assert.equal(trigger.classList.contains('helmx-toolbar-pill--err'), false)
        }
        assert.equal(trigger.textContent?.trim(), tc.expectedText)
        assert.ok(trigger.querySelector('svg') === null, 'pill must not render cpu icon')
        assert.ok(trigger.querySelector('[data-acp-mcp-warn-dot]') === null)
      } finally {
        mounted.unmount()
      }
    }

    // 4) No occupancy + hub_url_missing renders compact warning pill and opens Popover showing 未上报
    const missingMcpHarness = createAcpUiHarness({
      locale: 'zh-CN',
      conversationId: 11,
      sessionDocs: {
        [`11:${ACP_RUNTIME_SESSION_DOC}`]: {
          agentId: 'codex',
          agentName: 'Codex Remote',
          nodeId: 'remote-1',
          cwd: '/srv/remote',
          processState: 'standby',
          mcpStatus: 'hub_url_missing',
          updatedAt: 1700000001000,
        },
      },
    })
    const missingMcpMount = mountUi(
      React.createElement(AcpComposerStatus, {
        conversation: { id: 11, model: 'acp/codex/o3' } as never,
        effectiveModel: 'acp/codex/o3',
        inlinePopover: true,
      }),
      missingMcpHarness,
    )
    try {
      const trigger = missingMcpMount.container.querySelector<HTMLButtonElement>('.acp-context-trigger')
      assert.ok(trigger !== null)
      assert.ok(trigger.classList.contains('helmx-toolbar-pill--warn'))
      assert.equal(trigger.textContent?.trim(), 'MCP 未连通')
      await act(async () => {
        trigger.click()
      })
      const popText = missingMcpMount.container.textContent ?? ''
      assert.ok(popText.includes('未上报'))
      assert.ok(popText.includes('远端未配置 Hub URL'))
      assert.ok(popText.includes('remote-1'))
      assert.ok(popText.includes('/srv/remote'))
    } finally {
      missingMcpMount.unmount()
    }

    // 5) Occupancy from lastBinding (after restart when runtimeDoc is null) + hub_url_missing warning dot
    //    + Popover details (occupancy, latest turn usage, runtime/MCP/node/cwd) and ZERO execution drawer in chat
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
      toolSteps: [
        { callId: 'tc_p1', toolName: 'grep_search', status: 'done', input: { query: 'usage_update' }, resultText: '3 matches', afterContentIndex: 0 },
      ],
      usage: { inputTokens: 1200, cacheReadTokens: 400, outputTokens: 340, thoughtTokens: 120, totalTokens: 1940 },
      contextUsed: 24_500,
      contextSize: 1_000_000,
      mcpStatus: 'hub_url_missing',
      assistantTimestamp: 1700000010000,
      startedAt: 1700000000000,
      updatedAt: 1700000010000,
      finishedAt: 1700000010000,
    }
    const popHarness = createAcpUiHarness({
      locale: 'zh-CN',
      conversationId: 13,
      sessionDocs: {
        [`13:${ACP_TURNS_SESSION_DOC}`]: {
          turns: [lastTurn],
          lastBinding: {
            agentId: 'agy',
            agentName: 'Antigravity CLI',
            nodeId: 'gpu-2',
            cwd: '/srv/project',
            mcpStatus: 'hub_url_missing',
            contextUsed: 24_500,
            contextSize: 1_000_000,
            updatedAt: 1700000010000,
          },
        },
      },
    })
    const popMount = mountUi(
      React.createElement(AcpComposerStatus, {
        conversation: { id: 13, model: 'acp/agy/gemini-3-pro' } as never,
        effectiveModel: 'acp/agy/gemini-3-pro',
        inlinePopover: true,
      }),
      popHarness,
    )
    try {
      const trigger = popMount.container.querySelector<HTMLButtonElement>('.acp-context-trigger')
      assert.ok(trigger !== null)
      assert.equal(trigger.textContent?.trim(), '2.5%/1M')
      assert.ok(trigger.querySelector('[data-acp-mcp-warn-dot="true"]') !== null, 'occupancy + hub_url_missing must show subtle warning dot')

      // Click pill to open Popover
      await act(async () => {
        trigger.click()
      })
      const popText = popMount.container.textContent ?? ''
      assert.ok(popText.includes('24.5k / 1M (2.5%)'))
      assert.ok(popText.includes('usage_update'))
      assert.ok(popText.includes('1.2k'))
      assert.ok(popText.includes('400'))
      assert.ok(popText.includes('340'))
      assert.ok(popText.includes('120'))
      assert.ok(popText.includes('Antigravity CLI'))
      assert.ok(popText.includes('待启动'))
      assert.ok(popText.includes('远端未配置 Hub URL'))
      assert.ok(popText.includes('gpu-2'))
      assert.ok(popText.includes('/srv/project'))

      // Zero execution drawer button in chat popover
      const inspectBtn = [...popMount.container.querySelectorAll('button')].find((b) =>
        (b.textContent ?? '').includes('查看执行轨迹') || (b.textContent ?? '').includes('Inspect execution'),
      )
      assert.equal(inspectBtn, undefined, 'AcpComposerStatus must NOT render an execution drawer button in chat')
    } finally {
      popMount.unmount()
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

  test('ACP execution & turn parsers preserve strict/lenient rules, unknown-field ignoring, raw strings, and numeric bounds', () => {
    // Strict required fields & invalid status/number rejection
    assert.equal(parseAcpInspectOutput(null), undefined)
    assert.equal(
      parseAcpInspectOutput({
        executionId: 'acp_1',
        agentId: 'codex',
        nodeId: 'local',
        cwd: '/repo',
        model: 'acp/codex/o3',
        status: 'bogus',
        updatedAt: 100,
      }),
      undefined,
    )
    assert.equal(
      parseAcpInspectOutput({
        executionId: 'acp_1',
        agentId: 'codex',
        nodeId: 'local',
        cwd: '/repo',
        model: 'acp/codex/o3',
        status: 'completed',
        updatedAt: Number.NaN,
      }),
      undefined,
    )

    // Unknown fields ignored; whitespace-only inputPreview kept; untrimmed thoughtSummary/lastError kept; non-finite usage dropped
    const parsedInspect = parseAcpInspectOutput({
      executionId: ' acp_1 ',
      agentId: 'codex',
      nodeId: 'local',
      cwd: '/repo',
      model: 'acp/codex/o3',
      status: 'completed',
      updatedAt: 0,
      extraUnknown: { nested: true },
      thoughtSummary: '  indented thought  ',
      lastError: '  raw err  ',
      toolCalls: [
        'not-an-object',
        { title: 'missing-id' },
        { toolCallId: ' tc_1 ', title: ' read ', inputPreview: ' ', outputPreview: '', startedAt: Number.NaN },
      ],
      usage: { inputTokens: 10, outputTokens: Number.POSITIVE_INFINITY, totalTokens: 10 },
    })
    assert.ok(parsedInspect !== undefined)
    assert.equal(parsedInspect.executionId, 'acp_1')
    assert.equal(parsedInspect.thoughtSummary, '  indented thought  ')
    assert.equal(parsedInspect.lastError, '  raw err  ')
    assert.equal(parsedInspect.usage, undefined)
    assert.deepEqual(parsedInspect.toolCalls, [{ toolCallId: 'tc_1', title: 'read', inputPreview: ' ' }])
    assert.equal('extraUnknown' in parsedInspect, false)

    // Turn trace: defaults, usage finite bounds, contextUsed>=0 safe int, contextSize>0 safe int
    const turn = parseAcpTurnTrace({
      turnId: 't1',
      taskId: 7,
      agentId: 'codex',
      model: 'acp/codex/o3',
      status: 'completed',
      toolSteps: [
        { callId: 'tc_a', toolName: 'read', status: 'done' },
        { callId: 'tc_b', toolName: 'bash', status: 'running' },
      ],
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

    // Turns doc & runtime doc shared binding parsing + activeTurn in runtimeDoc only
    const turnsDoc = parseAcpTurnsDoc({
      turns: [
        { turnId: 't1', taskId: 1, agentId: 'codex', model: 'acp/codex/o3', status: 'running' },
        { turnId: '', taskId: 2, agentId: 'codex', model: 'acp/codex/o3', status: 'running' },
      ],
      lastBinding: {
        agentId: 'codex',
        mcpStatus: 'mounted',
        contextUsed: -1,
        contextSize: 1.5,
      },
    })
    assert.ok(turnsDoc !== null)
    assert.equal(turnsDoc.turns.length, 1)
    assert.deepEqual(turnsDoc.lastBinding, {
      agentId: 'codex',
      agentName: 'codex',
      nodeId: 'local',
      cwd: '',
      mcpStatus: 'mounted',
      updatedAt: 0,
    })

    assert.equal(parseAcpRuntimeDoc({ agentId: 'codex', mcpStatus: 'mounted', processState: 'invalid' }), null)
    assert.deepEqual(
      parseAcpRuntimeDoc({
        agentId: 'codex',
        mcpStatus: 'hub_url_missing',
        processState: 'warm',
        contextUsed: 42,
        contextSize: 200_000,
        activeTurn: { invalid: true },
        updatedAt: 99,
      }),
      {
        agentId: 'codex',
        agentName: 'codex',
        nodeId: 'local',
        cwd: '',
        mcpStatus: 'hub_url_missing',
        processState: 'warm',
        contextUsed: 42,
        contextSize: 200_000,
        activeTurn: null,
        updatedAt: 99,
      },
    )
  })

  test('locked inline-suffixed models strip bogus thinking badges & hide default thinking dropdown, while aggregated family models preserve effortModelIds & defaultEffort', async () => {
    // 1. Unit checks for hasInlineModelEffort, parseModelOptions, agentToDraft, buildSavePayloadFromDraft
    assert.equal(hasInlineModelEffort('claude-sonnet-5-5-medium'), true)
    assert.equal(hasInlineModelEffort('claude-sonnet-5-5-high'), true)
    assert.equal(hasInlineModelEffort('gemini-4-hydrogen-high'), true)
    assert.equal(hasInlineModelEffort('gemini-4-hydrogen-XHIGH'), true)
    assert.equal(hasInlineModelEffort('claude-sonnet-5-5'), false)
    assert.equal(hasInlineModelEffort('-high'), false)
    assert.equal(hasInlineModelEffort('   -low'), false)
    assert.equal(hasInlineModelEffort('high'), false)

    const parsedModels = parseModelOptions([
      {
        id: 'claude-sonnet-5-5-medium',
        displayName: 'claude-sonnet-5-5-medium',
        thinkingOptionId: 'thought_level',
        supportedThinkingValues: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'medium',
      },
      {
        id: 'claude-sonnet-5-5-high',
        displayName: 'Claude Sonnet 5.5 (High)',
        thinkingOptionId: 'thought_level',
        supportedThinkingValues: ['low', 'medium', 'high', 'xhigh'],
      },
      {
        id: 'claude-sonnet-5-5',
        displayName: 'Claude Sonnet 5.5',
        supportedThinkingValues: ['medium', 'high'],
        effortModelIds: {
          medium: 'claude-sonnet-5-5-medium',
          high: 'claude-sonnet-5-5-high',
          ' ': 'ignored',
        },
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
    assert.deepEqual(parsedModels[2]!.effortModelIds, {
      medium: 'claude-sonnet-5-5-medium',
      high: 'claude-sonnet-5-5-high',
    })
    assert.equal(parsedModels[2]!.defaultEffort, 'high')

    // Stale saved agents doc with locked inline-suffixed models + stale defaultThinkingLevel
    const staleAgentsDoc = {
      version: 1,
      agents: [
        {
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
          selectedModels: [
            {
              id: 'gemini-4-hydrogen-high',
              displayName: 'Gemini 4 Hydrogen (High)',
              thinkingOptionId: 'thought_level',
              supportedThinkingValues: ['low', 'medium', 'high', 'xhigh'],
            },
            {
              id: 'claude-sonnet-5-5-medium',
              displayName: 'claude-sonnet-5-5-medium',
              thinkingOptionId: 'thought_level',
              supportedThinkingValues: ['low', 'medium', 'high', 'xhigh'],
            },
          ],
          defaultModelId: 'gemini-4-hydrogen-high',
          defaultThinkingLevel: 'high',
          lastProbe: {
            at: 1700000000000,
            nodeId: 'local',
            ok: true,
            availableModels: [
              {
                id: 'claude-sonnet-5-5-medium',
                displayName: 'claude-sonnet-5-5-medium',
                thinkingOptionId: 'thought_level',
                supportedThinkingValues: ['low', 'medium', 'high', 'xhigh'],
              },
              {
                id: 'claude-sonnet-5-5-high',
                displayName: 'Claude Sonnet 5.5 (High)',
                thinkingOptionId: 'thought_level',
                supportedThinkingValues: ['low', 'medium', 'high', 'xhigh'],
              },
              {
                id: 'gemini-4-hydrogen-high',
                displayName: 'Gemini 4 Hydrogen (High)',
                thinkingOptionId: 'thought_level',
                supportedThinkingValues: ['low', 'medium', 'high', 'xhigh'],
              },
            ],
          },
        },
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
    if (staleBuilt.ok) {
      assert.equal(staleBuilt.payload['defaultThinkingLevel'], undefined)
    }

    // 2. UI test: stale saved doc renders ZERO low/medium/high/xhigh badges, hides 默认思考档位,
    //    and deduplicates displayName === id
    const harness = createAcpUiHarness({
      locale: 'zh-CN',
      docs: {
        [`${ACP_PLUGIN_ID}/${ACP_AGENTS_DOC}`]: staleAgentsDoc,
        [`${ACP_PLUGIN_ID}/${ACP_STATUS_DOC}`]: { byAgent: {} },
      },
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
                effortModelIds: {
                  medium: 'claude-sonnet-5-5-medium',
                  high: 'claude-sonnet-5-5-high',
                },
                defaultEffort: 'high',
              },
            ],
            diagnostics: [],
          }
        }
        if (actionId === 'save') {
          return { agent: { id: 'agy' }, parkedProcesses: 0 }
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
      const modelRowsText = [...mounted.container.querySelectorAll('.acp-model-meta')]
        .map((el) => el.textContent?.trim() ?? '')
        .filter((s) => s.length > 0)
      assert.deepEqual(modelRowsText, [], 'locked inline-suffixed models must render ZERO thinking badges')

      const drawerText = mounted.container.textContent ?? ''
      assert.equal(drawerText.includes('low/medium/high/xhigh'), false)
      assert.equal(drawerText.includes('默认思考档位'), false, '默认思考档位 dropdown must be hidden for locked inline-suffixed default model')
      assert.equal(
        drawerText.includes('claude-sonnet-5-5-medium (claude-sonnet-5-5-medium)'),
        false,
        'displayName === id must not duplicate id in parentheses',
      )
      assert.ok(drawerText.includes('claude-sonnet-5-5-medium'))

      // Click Probe Models -> returns aggregated family claude-sonnet-5-5
      const probeBtn = [...mounted.container.querySelectorAll('button')].find((b) =>
        (b.textContent ?? '').includes('探测模型'),
      )
      assert.ok(probeBtn !== undefined)
      await act(async () => {
        probeBtn.click()
        await Promise.resolve()
      })

      const badgesAfterProbe = [...mounted.container.querySelectorAll('.acp-model-meta')]
        .map((el) => el.textContent?.trim() ?? '')
        .filter((s) => s.length > 0)
      assert.deepEqual(badgesAfterProbe, ['medium/high'])

      // Uncheck the two stale suffixed models and check the aggregated family model so it becomes defaultModelId
      const modelRows = [...mounted.container.querySelectorAll('.acp-model-row')]
      const checkboxFor = (textFragment: string): HTMLButtonElement => {
        const row = modelRows.find((r) => (r.textContent ?? '').includes(textFragment))
        assert.ok(row !== undefined, `missing model row containing ${textFragment}`)
        const cb = row.querySelector<HTMLButtonElement>('button[role="checkbox"]')
        assert.ok(cb !== null)
        return cb
      }

      await act(async () => {
        checkboxFor('Claude Sonnet 5.5 (claude-sonnet-5-5)').click()
      })
      await act(async () => {
        checkboxFor('Gemini 4 Hydrogen (High)').click()
      })
      await act(async () => {
        checkboxFor('claude-sonnet-5-5-medium').click()
      })

      // Now claude-sonnet-5-5 is the active default model -> 默认思考档位 dropdown must appear!
      assert.ok(
        (mounted.container.textContent ?? '').includes('默认思考档位'),
        '默认思考档位 dropdown must appear for aggregated family model',
      )

      // Click Save -> payload preserves effortModelIds & defaultEffort on claude-sonnet-5-5
      const saveBtn = [...mounted.container.querySelectorAll('button')].find(
        (b) => (b.textContent ?? '').trim() === '保存',
      )
      assert.ok(saveBtn !== undefined)
      await act(async () => {
        saveBtn.click()
        await Promise.resolve()
      })

      const saveCall = harness.actionCalls.find((c) => c.actionId === 'save')
      assert.ok(saveCall !== undefined)
      const savePayload = saveCall.input as {
        defaultModelId?: string
        defaultThinkingLevel?: string
        selectedModels: Array<{
          id: string
          supportedThinkingValues?: string[]
          effortModelIds?: Record<string, string>
          defaultEffort?: string
        }>
      }
      assert.equal(savePayload.defaultModelId, 'claude-sonnet-5-5')
      assert.equal(savePayload.defaultThinkingLevel, undefined)
      assert.equal(savePayload.selectedModels.length, 1)
      assert.deepEqual(savePayload.selectedModels[0]!.supportedThinkingValues, ['medium', 'high'])
      assert.deepEqual(savePayload.selectedModels[0]!.effortModelIds, {
        medium: 'claude-sonnet-5-5-medium',
        high: 'claude-sonnet-5-5-high',
      })
      assert.equal(savePayload.selectedModels[0]!.defaultEffort, 'high')
    } finally {
      mounted.unmount()
    }
  })
})
