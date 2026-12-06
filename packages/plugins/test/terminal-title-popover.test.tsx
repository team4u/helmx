/**
 * Happy-DOM tests for `TerminalTitlePopover` and clickable topbar title detail popover
 * inside `TerminalWorkspaceScreen`:
 * - Renders full metadata kv-grid (status light + warn tone, terminal ID, node label + offline note,
 *   working dir, preset name, model, foreground command, pane title, cols x rows, tmux session,
 *   clients, conversation ID, created & last activity timestamps);
 * - Clicking topbar `.pane-title-btn` in hosted `ScreenFrame` opens `.pane-title-popover` and
 *   triggers `list` hydration to populate fresh runtime fields;
 * - Overview mode omits `titlePopover` so its topbar title stays a plain non-clickable `span.pane-title`.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'node:test'
import { registerHooks } from 'node:module'
import * as React from 'react'
import { act, useCallback, useMemo, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ensureHappyDom, resetHappyDom } from '@helmx/test-kit/dom'
import type {
  NodeInfo,
  PluginClientContext as PluginClientContextType,
  PluginSummary,
  Profile,
} from '@helmx/protocol/browser'
import {
  ScreenFrame,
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

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.css')) {
      return { format: 'module', shortCircuit: true, source: 'export default ""' }
    }
    return nextLoad(url, context)
  },
})

const {
  BUILTIN_DEFAULT_PRESETS,
  TERMINAL_PLUGIN_ID,
  TERMINAL_PRESETS_DOC,
  TERMINAL_SESSIONS_DOC,
  TERMINAL_SUMMARY_DOC,
  defaultAgentSignal,
  formatTerminalFullTimestamp,
} = await import('../src/terminal/client/types.ts')
const { TerminalTitlePopover } = await import('../src/terminal/client/TerminalTitlePopover.tsx')
const { TerminalWorkspaceScreen } = await import('../src/terminal/client/screen.tsx')
import type { TerminalListItem } from '../src/terminal/client/types.ts'
import type { XtermAddonConstructors } from '../src/terminal/client/xterm-manager.ts'

const TIMEOUT = { timeout: 60_000 } as const

function createMinimalXtermCtors(): XtermAddonConstructors {
  class MinimalTerminal {
    cols = 80
    rows = 24
    options: Record<string, unknown> = {}
    buffer = {
      active: {
        type: 'normal' as const,
        cursorY: 0,
        baseY: 0,
        viewportY: 0,
        length: 0,
        getLine: () => undefined,
      },
    }
    loadAddon(): void {}
    open(container: HTMLElement): void {
      const screen = document.createElement('div')
      screen.className = 'xterm-screen'
      container.appendChild(screen)
    }
    write(): void {}
    reset(): void {}
    resize(cols: number, rows: number): void {
      this.cols = cols
      this.rows = rows
    }
    refresh(): void {}
    clearTextureAtlas(): void {}
    hasSelection(): boolean {
      return false
    }
    getSelection(): string {
      return ''
    }
    clearSelection(): void {}
    paste(): void {}
    attachCustomKeyEventHandler(): void {}
    registerLinkProvider(): { dispose(): void } {
      return { dispose: () => {} }
    }
    focus(): void {}
    blur(): void {}
    scrollToBottom(): void {}
    onData(): { dispose(): void } {
      return { dispose: () => {} }
    }
    onBell(): { dispose(): void } {
      return { dispose: () => {} }
    }
    onTitleChange(): { dispose(): void } {
      return { dispose: () => {} }
    }
    onSelectionChange(): { dispose(): void } {
      return { dispose: () => {} }
    }
    onScroll(): { dispose(): void } {
      return { dispose: () => {} }
    }
    onWriteParsed(): { dispose(): void } {
      return { dispose: () => {} }
    }
    parser = {
      registerOscHandler: () => ({ dispose: () => {} }),
    }
    dispose(): void {}
  }
  class MinimalAddon {
    activate(): void {}
    fit(): void {}
    proposeDimensions() {
      return { cols: 80, rows: 24 }
    }
    findNext(): boolean {
      return false
    }
    findPrevious(): boolean {
      return false
    }
    clearDecorations(): void {}
    onResultsChanged(): { dispose(): void } {
      return { dispose: () => {} }
    }
    onContextLoss(): { dispose(): void } {
      return { dispose: () => {} }
    }
    dispose(): void {}
  }
  return {
    TerminalCtor: MinimalTerminal as unknown as XtermAddonConstructors['TerminalCtor'],
    FitAddonCtor: MinimalAddon as unknown as XtermAddonConstructors['FitAddonCtor'],
    SearchAddonCtor: MinimalAddon as unknown as XtermAddonConstructors['SearchAddonCtor'],
    WebLinksAddonCtor: MinimalAddon as unknown as XtermAddonConstructors['WebLinksAddonCtor'],
    WebglAddonCtor: MinimalAddon as unknown as XtermAddonConstructors['WebglAddonCtor'],
  }
}

interface HarnessOptions {
  locale?: HelmxLocale
  docs?: Record<string, unknown>
  nodes?: NodeInfo[]
  onAction?: (actionId: string, input: unknown) => unknown | Promise<unknown>
}

function createHarness(options?: HarnessOptions) {
  const locale: HelmxLocale = options?.locale ?? 'zh-CN'
  const docs = new Map<string, unknown>(Object.entries(options?.docs ?? {}))
  const nodes: NodeInfo[] = options?.nodes ?? [
    { id: 'local', kind: 'local', online: true, hostname: 'dev-host', platform: 'linux' },
    { id: 'gpu-1', kind: 'byom', online: true, hostname: 'gpu-box', platform: 'linux' },
  ]
  const profiles: Profile[] = [{ id: 'assistant', name: 'Assistant' } as Profile]
  const pluginsSnapshot = {
    plugins: [{ id: 'builtin:changes', enabled: true, status: 'active' } as PluginSummary],
    screens: [],
  }
  const actionCalls: Array<{ actionId: string; input: unknown }> = []

  const invokeAction = async (actionId: string, input: unknown): Promise<unknown> => {
    actionCalls.push({ actionId, input })
    if (options?.onAction) return await options.onAction(actionId, input)
    return { items: [] }
  }

  const ctx: PluginClientContextType = {
    pluginId: TERMINAL_PLUGIN_ID,
    callAction: (actionId, input) => invokeAction(actionId, input),
    fetchRoute: async () => new Response('{}', { status: 200 }),
    submitInput: async () => {},
    openScreen: () => {},
    closeScreen: () => {},
    openSplitScreen: () => {},
    openAgentStandby: () => {},
    openConversationDrawer: () => {},
    openArtifact: () => {},
    openWorkbench: () => {},
    closeWorkbench: () => {},
    notify: () => {},
    getPluginDoc: async (docName) => docs.get(`${TERMINAL_PLUGIN_ID}/${docName}`),
    getPluginSessionDoc: async () => undefined,
    theme: 'dark',
    locale,
    translate: (text) => resolveLocalizedText(text, locale),
  }

  const hostPort = {
    getAuthenticated: () => true,
    subscribeAuthenticated: () => () => {},
    getTheme: () => 'dark' as const,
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
    getPluginsSnapshot: () => pluginsSnapshot,
    subscribePlugins: () => () => {},
    getNodes: () => nodes,
    subscribeNodes: () => () => {},
    listNodeDirs: async () => ({ path: '/workspace', entries: [] }),
    getProfiles: () => profiles,
    subscribeProfiles: () => () => {},
    getPluginDocValue: (docKey: string) => docs.get(docKey),
    hasPluginDoc: (docKey: string) => docs.has(docKey),
    subscribePluginDoc: () => () => {},
    ensurePluginDoc: async (pid: string, name: string) => docs.get(`${pid}/${name}`),
    getPluginSessionDoc: async () => undefined,
    subscribeSessionDoc: () => () => {},
    getSessionDocState: () => ({ hasValue: false, deleted: false, connected: true }),
    invokePluginAction: (_pid: string, actionId: string, input: unknown) =>
      invokeAction(actionId, input),
    submitConversationInput: async () => {},
    openTarget: () => {},
    closeTarget: () => {},
    openAgentStandby: () => {},
    openConversationDrawer: () => {},
    openArtifactPreview: () => {},
    setWorkbenchOpen: () => {},
    setWorkbenchTab: () => {},
    notify: () => {},
    slots: { collectItems: () => [], renderItem: () => null },
    markdown: { render: () => null },
    artifacts: { getUrl: () => '' },
  } as unknown as PluginClientHostPort

  const uiStore = new UiStateStore()
  return { ctx, hostPort, uiStore, locale, actionCalls }
}

/** Minimal hosted ScreenFrame shell mirroring `ScreenHost` title/actions/toolbar slots. */
function HostedScreenShell({
  title,
  multiDocHosted = true,
  children,
}: {
  title: string
  multiDocHosted?: boolean
  children: React.ReactNode
}): React.JSX.Element {
  const [headerTitleSlot, setHeaderTitleSlot] = useState<HTMLSpanElement | null>(null)
  const [headerActionsSlot, setHeaderActionsSlot] = useState<HTMLDivElement | null>(null)
  const [toolbarSlot, setToolbarSlot] = useState<HTMLDivElement | null>(null)
  const [titleClaimed, setTitleClaimed] = useState(false)
  const [dynamicTitle, setDynamicTitle] = useState<string | undefined>(undefined)

  const handleHeaderTitleClaimChange = useCallback((claimed: boolean) => {
    setTitleClaimed(claimed)
  }, [])

  const resolvedTitle = dynamicTitle?.trim() || title

  const hostState = useMemo<ScreenHostState>(
    () => ({
      hosted: true,
      active: true,
      multiDocHosted,
      headerTitleSlot,
      headerTitle: resolvedTitle,
      onHeaderTitleClaimChange: handleHeaderTitleClaimChange,
      headerActionsSlot,
      toolbarSlot,
      onTabMetaChange: (meta) => {
        if (meta.title !== undefined) setDynamicTitle(meta.title)
      },
    }),
    [
      multiDocHosted,
      headerTitleSlot,
      resolvedTitle,
      handleHeaderTitleClaimChange,
      headerActionsSlot,
      toolbarSlot,
    ],
  )

  return (
    <ScreenFrame
      title={resolvedTitle}
      titleHidden={titleClaimed}
      titleSlot={<span ref={setHeaderTitleSlot} className="pane-title-slot" />}
      actions={<div ref={setHeaderActionsSlot} className="pane-actions-slot" />}
      toolbar={<div ref={setToolbarSlot} className="screen-host-toolbar-slot" />}
    >
      <ScreenHostContext.Provider value={hostState}>{children}</ScreenHostContext.Provider>
    </ScreenFrame>
  )
}

async function flushMicroAndMacro(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 15))
  })
}

let activeRoot: Root | null = null
let activeContainer: HTMLElement | null = null

afterEach(() => {
  if (activeRoot !== null) {
    act(() => {
      activeRoot?.unmount()
    })
    activeRoot = null
  }
  activeContainer?.remove()
  activeContainer = null
  resetHappyDom()
}, { timeout: 60_000 })

function mountInProviders(
  harness: ReturnType<typeof createHarness>,
  element: React.ReactNode,
): HTMLElement {
  ensureHappyDom()
  activeContainer = document.createElement('div')
  document.body.appendChild(activeContainer)
  activeRoot = createRoot(activeContainer)
  act(() => {
    activeRoot?.render(
      <UiLocaleProvider locale={harness.locale}>
        <UiStateProvider store={harness.uiStore}>
          <UiStateScope owner={`plugin:${TERMINAL_PLUGIN_ID}`}>
            <UiScope pluginId={TERMINAL_PLUGIN_ID}>
              <PluginClientHostContext.Provider value={harness.hostPort}>
                <PluginClientContext.Provider value={harness.ctx}>
                  {element}
                </PluginClientContext.Provider>
              </PluginClientHostContext.Provider>
            </UiScope>
          </UiStateScope>
        </UiStateProvider>
      </UiLocaleProvider>,
    )
  })
  return activeContainer
}

describe('TerminalTitlePopover & topbar title popover', () => {
  test('TerminalTitlePopover renders full metadata rows, status light, warn highlight, and offline note', TIMEOUT, () => {
    const createdAt = Date.UTC(2026, 3, 10, 9, 15, 30)
    const lastActivityAt = Date.UTC(2026, 3, 10, 10, 45, 5)
    const terminal: TerminalListItem = {
      id: 'term-42',
      nodeId: 'gpu-1',
      cwd: '/workspace/helmx',
      title: 'Claude Refactor',
      presetId: 'claude',
      model: 'claude-sonnet-4-6',
      tmuxSessionName: 'helmx_term_42',
      generation: 2,
      conversationId: 88,
      createdAt,
      desiredState: 'open',
      processState: 'running',
      agentSignal: {
        kind: 'needs_attention',
        source: 'hook',
        confidence: 'high',
        summary: 'Approve git push',
        updatedAt: lastActivityAt,
      },
      unreadAttention: true,
      attachedClients: 2,
      foregroundCommand: 'claude',
      paneTitle: 'Claude Code — helmx',
      cols: 140,
      rows: 42,
      lastActivityAt,
      nodeOnline: false,
    }
    const nodeNames = new Map<string, string>([['gpu-1', 'gpu-box']])
    const harness = createHarness({ locale: 'zh-CN' })
    const host = mountInProviders(
      harness,
      <TerminalTitlePopover
        terminal={terminal}
        presets={BUILTIN_DEFAULT_PRESETS}
        nodeNames={nodeNames}
      />,
    )

    assert.equal(host.querySelector('.pane-title-popover-heading')?.textContent, 'Claude Refactor')
    const meta = host.querySelector<HTMLElement>('.kv-grid.pane-title-popover-meta')
    assert.ok(meta !== null, '应渲染 .kv-grid.pane-title-popover-meta')

    const statusVal = meta.querySelector<HTMLElement>('.term-title-popover-status')
    assert.ok(statusVal !== null, '状态行应使用 .term-title-popover-status')
    assert.equal(
      statusVal.classList.contains('pane-title-meta-warn'),
      true,
      'needs_attention 状态应附带 .pane-title-meta-warn',
    )
    assert.ok(statusVal.querySelector('.helmx-status-light') !== null, '活跃状态应渲染 StatusLight')
    assert.ok((statusVal.textContent ?? '').includes('待确认'))
    assert.ok((statusVal.textContent ?? '').includes('Approve git push'))

    const text = meta.textContent ?? ''
    assert.ok(text.includes('term-42'), '应显示终端 ID')
    assert.ok(text.includes('gpu-box (gpu-1)'), '节点名称不同时应显示 name (id)')
    assert.ok(text.includes('离线'), '节点离线时应显示离线注记')
    assert.ok(text.includes('/workspace/helmx'), '应显示工作目录')
    assert.ok(text.includes('Claude Code'), '应显示预设显示名')
    assert.ok(text.includes('claude-sonnet-4-6'), '应显示模型')
    assert.ok(text.includes('claude'), '应显示前台进程')
    assert.ok(text.includes('Claude Code — helmx'), 'paneTitle 与 title 不同时应显示窗格标题')
    assert.ok(text.includes('140 × 42'), '应显示终端尺寸')
    assert.ok(text.includes('helmx_term_42'), '应显示 tmux 会话名')
    assert.ok(text.includes('2'), '应显示连接数')
    assert.ok(text.includes('#88'), '应显示关联会话 ID')
    assert.ok(text.includes(formatTerminalFullTimestamp(createdAt)), '应显示创建时间')
    assert.ok(text.includes(formatTerminalFullTimestamp(lastActivityAt)), '应显示最近活动时间')
  })

  test('TerminalTitlePopover omits paneTitle when identical to title and stays calm when idle', TIMEOUT, () => {
    const terminal: TerminalListItem = {
      id: 'term-idle',
      nodeId: 'local',
      cwd: '/home/dev',
      title: 'zsh',
      presetId: 'shell',
      generation: 1,
      createdAt: 0,
      desiredState: 'open',
      processState: 'running',
      agentSignal: defaultAgentSignal('unknown'),
      unreadAttention: false,
      attachedClients: 0,
      paneTitle: 'zsh',
      nodeOnline: true,
    }
    const harness = createHarness({ locale: 'en' })
    const host = mountInProviders(
      harness,
      <TerminalTitlePopover
        terminal={terminal}
        presets={BUILTIN_DEFAULT_PRESETS}
        nodeNames={new Map([['local', 'local']])}
      />,
    )

    const statusVal = host.querySelector<HTMLElement>('.term-title-popover-status')
    assert.ok(statusVal !== null)
    assert.equal(statusVal.classList.contains('pane-title-meta-warn'), false)
    assert.ok(statusVal.querySelector('.helmx-status-light') === null, '静默空闲态不渲染 StatusLight')
    assert.equal(statusVal.textContent, 'Running')
    assert.equal((host.textContent ?? '').includes('Pane title'), false, 'paneTitle 与 title 相同应隐藏')
    assert.equal((host.textContent ?? '').includes('Model'), false, '无模型时隐藏模型行')
    assert.equal((host.textContent ?? '').includes('Size'), false, '无尺寸时隐藏尺寸行')
  })

  test('TerminalWorkspaceScreen: active terminal title clicks open popover and hydrates via list; Overview stays non-clickable', TIMEOUT, async () => {
    const createdAt = Date.UTC(2026, 4, 1, 8, 0, 0)
    const lastActivityAt = Date.UTC(2026, 4, 1, 8, 30, 0)
    const docs: Record<string, unknown> = {
      [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SESSIONS_DOC}`]: {
        items: [
          {
            id: 'term-1',
            nodeId: 'gpu-1',
            cwd: '/srv/app',
            title: 'API Server',
            presetId: 'agy',
            model: 'gemini-4-neon-high',
            tmuxSessionName: 'helmx_api_1',
            generation: 1,
            createdAt,
            desiredState: 'open',
          },
        ],
      },
      [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SUMMARY_DOC}`]: {
        attentionCount: 0,
        attentionTone: 'neutral',
        hasWorking: true,
        items: [
          {
            id: 'term-1',
            processState: 'running',
            signalKind: 'working',
            unreadAttention: false,
            attachedClients: 1,
          },
        ],
      },
      [`${TERMINAL_PLUGIN_ID}/${TERMINAL_PRESETS_DOC}`]: { items: [] },
    }

    const harness = createHarness({
      locale: 'zh-CN',
      docs,
      onAction: (actionId) => {
        if (actionId === 'list') {
          return {
            items: [
              {
                id: 'term-1',
                processState: 'running',
                agentSignal: {
                  kind: 'working',
                  source: 'output_heuristic',
                  confidence: 'medium',
                  summary: 'Running tests',
                  updatedAt: lastActivityAt,
                },
                foregroundCommand: 'pnpm test',
                paneTitle: 'vitest watch',
                cols: 120,
                rows: 36,
                attachedClients: 3,
                lastActivityAt,
                nodeOnline: true,
              },
            ],
          }
        }
        return { ok: true }
      },
    })

    const host = mountInProviders(
      harness,
      <HostedScreenShell title="终端" multiDocHosted>
        <TerminalWorkspaceScreen
          params={{ id: 'term-1' }}
          inlineDrawer
          wsOptionsOverride={{
            // Avoid real WebSocket/network attempts in unit test
            fetchTicket: async () => {
              throw new Error('offline-test')
            },
            reconnect: false,
          }}
          xtermCtors={createMinimalXtermCtors()}
        />
      </HostedScreenShell>,
    )
    await flushMicroAndMacro()

    const titleGroup = host.querySelector<HTMLElement>('.pane-topbar .pane-title-group')
    assert.ok(titleGroup !== null)
    assert.ok(titleGroup.querySelector('span.pane-title') === null, '活动终端应隐藏静态标题 span')
    const triggerBtn = titleGroup.querySelector<HTMLButtonElement>(
      'button.pane-title.pane-title-btn[data-testid="screen-title-popover-trigger"]',
    )
    assert.ok(triggerBtn !== null, '活动终端顶栏应渲染可点击的标题按钮')
    assert.equal(triggerBtn.textContent, 'API Server')

    const listCallsBefore = harness.actionCalls.filter((c) => c.actionId === 'list').length
    assert.equal(listCallsBefore, 0, '打开标题浮层前不应触发 list 补水')

    await act(async () => {
      triggerBtn.click()
    })
    await flushMicroAndMacro()

    const listCallsAfter = harness.actionCalls.filter((c) => c.actionId === 'list').length
    assert.equal(listCallsAfter, 1, '打开标题详情浮层后应触发一次 list 补水')

    const popover = document.body.querySelector<HTMLElement>('.pane-title-popover')
    assert.ok(popover !== null, '点击标题后应渲染 .pane-title-popover')
    const popText = popover.textContent ?? ''
    assert.ok(popText.includes('API Server'))
    assert.ok(popText.includes('term-1'))
    assert.ok(popText.includes('gpu-box (gpu-1)'))
    assert.ok(popText.includes('/srv/app'))
    assert.ok(popText.includes('Antigravity (agy)'))
    assert.ok(popText.includes('gemini-4-neon-high'))
    assert.ok(popText.includes('pnpm test'), 'list 补水后应显示最新 foregroundCommand')
    assert.ok(popText.includes('vitest watch'), 'list 补水后应显示最新 paneTitle')
    assert.ok(popText.includes('120 × 36'), 'list 补水后应显示最新 cols × rows')
    assert.ok(popText.includes('helmx_api_1'))
    assert.ok(popText.includes(formatTerminalFullTimestamp(createdAt)))
    assert.ok(popText.includes(formatTerminalFullTimestamp(lastActivityAt)))

    // Inline Rename & 1-click Copy buttons (Terminal ID / Working dir / tmux session)
    assert.ok(popover.querySelector('[data-testid="terminal-title-popover-rename"]') !== null)
    const copyIdBtn = popover.querySelector<HTMLButtonElement>(
      '[data-testid="terminal-title-popover-copy-id"]',
    )
    const copyCwdBtn = popover.querySelector<HTMLButtonElement>(
      '[data-testid="terminal-title-popover-copy-cwd"]',
    )
    const copyTmuxBtn = popover.querySelector<HTMLButtonElement>(
      '[data-testid="terminal-title-popover-copy-tmux"]',
    )
    assert.ok(copyIdBtn !== null)
    assert.ok(copyCwdBtn !== null)
    assert.ok(copyTmuxBtn !== null)

    const copiedTexts: string[] = []
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copiedTexts.push(text)
        },
      },
    })
    await act(async () => {
      copyIdBtn.click()
      copyCwdBtn.click()
      copyTmuxBtn.click()
    })
    assert.deepEqual(copiedTexts, ['term-1', '/srv/app', 'helmx_api_1'])

    const renameBtn = popover.querySelector<HTMLButtonElement>(
      '[data-testid="terminal-title-popover-rename"]',
    )!
    await act(async () => {
      renameBtn.click()
    })
    await flushMicroAndMacro()
    assert.ok(
      document.body.querySelector('[data-testid="terminal-rename-dialog-input"]') !== null ||
        document.body.querySelector('input[value="API Server"]') !== null,
      '点击标题浮层内的重命名按钮应打开重命名弹窗',
    )

    // Unmount and mount Overview mode (multiDocHosted without params.id)
    act(() => {
      activeRoot?.unmount()
    })
    activeRoot = null
    activeContainer?.remove()
    activeContainer = null
    document.body.innerHTML = ''

    const overviewHost = mountInProviders(
      harness,
      <HostedScreenShell title="终端" multiDocHosted>
        <TerminalWorkspaceScreen
          params={{}}
          inlineDrawer
          xtermCtors={createMinimalXtermCtors()}
        />
      </HostedScreenShell>,
    )
    await flushMicroAndMacro()

    const overviewTitleGroup = overviewHost.querySelector<HTMLElement>(
      '.pane-topbar .pane-title-group',
    )
    assert.ok(overviewTitleGroup !== null)
    assert.ok(
      overviewTitleGroup.querySelector('.pane-title-btn') === null,
      'Overview 模式下顶栏标题不得可点击',
    )
    const staticTitle = overviewTitleGroup.querySelector<HTMLElement>('span.pane-title')
    assert.ok(staticTitle !== null, 'Overview 模式下应保留静态 span.pane-title')
    assert.equal(staticTitle.textContent, '终端')
  })
})
