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
const { isAcpExternalExecution } = await import('../src/acp/client/execution-models.ts')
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
  onAction?: (actionId: string, input: unknown) => unknown | Promise<unknown>
}) {
  const locale = opts?.locale ?? 'en'
  const docs = new Map<string, unknown>(Object.entries(opts?.docs ?? {}))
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

  const ctx: PluginClientContextType = {
    pluginId: ACP_PLUGIN_ID,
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
    getPluginSessionDoc: async () => undefined,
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
    getPluginDocValue: (docKey: string) => docs.get(docKey),
    hasPluginDoc: (docKey: string) => docs.has(docKey),
    subscribePluginDoc: () => () => {},
    ensurePluginDoc: async (pid: string, name: string) => docs.get(`${pid}/${name}`),
    getPluginSessionDoc: async () => undefined,
    subscribeSessionDoc: () => () => {},
    getSessionDocState: () => ({ hasValue: false, deleted: false, connected: true }),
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
        modules: ['screen.tsx', 'settings.tsx', 'execution-slot.tsx'],
      })
      assert.equal(Object.keys(built.manifest.modules).length, 3)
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
              dialect: 'agy',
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
      const badDraft = { ...createEmptyDraft(), id: 'agy', name: 'AGY', defaultCwd: './rel' }
      assert.equal(buildSavePayloadFromDraft(badDraft).ok, false)
      const emptyDraft = { ...createEmptyDraft(), id: 'agy', name: 'AGY', defaultCwd: '   ' }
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
              dialect: 'agy',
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
    assert.equal(claudePreset.command, 'claude-agent-acp')
    assert.equal(codexPreset.command, 'codex-acp')
    assert.deepEqual(codexPreset.envRows, [{ key: 'NO_BROWSER', value: '1' }])
    assert.equal(ACP_AGENT_PRESETS.length, 4)

    const baseDraft = { ...createEmptyDraft(), defaultNodeId: 'gpu-1', defaultCwd: '/srv/work' }
    const applied = applyPresetToDraft(baseDraft, codexPreset, ['codex'])
    assert.equal(applied.id, 'codex-2')
    assert.equal(applied.defaultNodeId, 'gpu-1')
    assert.equal(applied.defaultCwd, '/srv/work')
    assert.equal(applied.dialect, 'generic')
    assert.equal(applied.command, 'codex-acp')
    assert.deepEqual(applied.secretWriteRows, [{ key: 'OPENAI_API_KEY', value: '' }])
    const built = buildSavePayloadFromDraft(applied)
    assert.equal(built.ok, true)
    if (built.ok) {
      assert.equal(built.payload['secretEnv'], undefined, 'blank preset secret key must not be persisted')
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
      assert.ok(inputs.some((i) => i.value === 'ANTHROPIC_API_KEY'))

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
      assert.ok(afterInputs.some((i) => i.value === 'OPENAI_API_KEY'))
    } finally {
      drawerMounted.unmount()
    }
  })
})
