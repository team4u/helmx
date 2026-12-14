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
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { useCallback, useMemo, useState } from 'react'
import { resetHappyDom } from '@helmx/test-kit/dom'
import { ScreenFrame, ScreenHostContext, type ScreenHostState } from '@helmx/ui'
import {
  actClick,
  actFlush,
  createFakeXtermAddonConstructors,
  createTerminalHostPort as createHarness,
  makeTerminalSession,
  makeTerminalViewItem,
  mustQuery,
  registerTerminalCssStub,
  withMountedTerminal,
} from './helpers/terminal-test-harness.js'

registerTerminalCssStub()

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

const createMinimalXtermCtors = () => createFakeXtermAddonConstructors().ctors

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

afterEach(() => {
  resetHappyDom()
})

describe('TerminalTitlePopover & topbar title popover', () => {
  test('TerminalTitlePopover renders full metadata rows, status light, warn highlight, and offline note', async () => {
    const createdAt = Date.UTC(2026, 3, 10, 9, 15, 30)
    const lastActivityAt = Date.UTC(2026, 3, 10, 10, 45, 5)
    const terminal = makeTerminalViewItem({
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
    })
    const harness = createHarness({ locale: 'zh-CN' })
    await withMountedTerminal(
      <TerminalTitlePopover
        terminal={terminal}
        presets={BUILTIN_DEFAULT_PRESETS}
        nodeNames={new Map([['gpu-1', 'gpu-box']])}
      />,
      harness,
      ({ container: host }) => {
        assert.equal(host.querySelector('.pane-title-popover-heading')?.textContent, 'Claude Refactor')
        const meta = mustQuery(host, '.kv-grid.pane-title-popover-meta', '应渲染 .kv-grid.pane-title-popover-meta')
        const statusVal = mustQuery(meta, '.term-title-popover-status', '状态行应使用 .term-title-popover-status')
        assert.equal(
          statusVal.classList.contains('pane-title-meta-warn'),
          true,
          'needs_attention 状态应附带 .pane-title-meta-warn',
        )
        assert.ok(statusVal.querySelector('.helmx-status-light') !== null, '活跃状态应渲染 StatusLight')
        assert.ok((statusVal.textContent ?? '').includes('待确认'))
        assert.ok((statusVal.textContent ?? '').includes('Approve git push'))

        const text = meta.textContent ?? ''
        for (const [needle, msg] of [
          ['term-42', '应显示终端 ID'],
          ['gpu-box (gpu-1)', '节点名称不同时应显示 name (id)'],
          ['离线', '节点离线时应显示离线注记'],
          ['/workspace/helmx', '应显示工作目录'],
          ['Claude Code', '应显示预设显示名'],
          ['claude-sonnet-4-6', '应显示模型'],
          ['claude', '应显示前台进程'],
          ['Claude Code — helmx', 'paneTitle 与 title 不同时应显示窗格标题'],
          ['140 × 42', '应显示终端尺寸'],
          ['helmx_term_42', '应显示 tmux 会话名'],
          ['2', '应显示连接数'],
          ['#88', '应显示关联会话 ID'],
          [formatTerminalFullTimestamp(createdAt), '应显示创建时间'],
          [formatTerminalFullTimestamp(lastActivityAt), '应显示最近活动时间'],
        ] as const) {
          assert.ok(text.includes(needle), msg)
        }
      },
    )
  })

  test('TerminalTitlePopover omits paneTitle when identical to title and stays calm when idle', async () => {
    const terminal = makeTerminalViewItem({
      id: 'term-idle',
      cwd: '/home/dev',
      title: 'zsh',
      createdAt: 0,
      agentSignal: defaultAgentSignal('unknown'),
      attachedClients: 0,
      paneTitle: 'zsh',
    })
    const harness = createHarness({ locale: 'en' })
    await withMountedTerminal(
      <TerminalTitlePopover
        terminal={terminal}
        presets={BUILTIN_DEFAULT_PRESETS}
        nodeNames={new Map([['local', 'local']])}
      />,
      harness,
      ({ container: host }) => {
        const statusVal = mustQuery(host, '.term-title-popover-status')
        assert.equal(statusVal.classList.contains('pane-title-meta-warn'), false)
        assert.ok(statusVal.querySelector('.helmx-status-light') === null, '静默空闲态不渲染 StatusLight')
        assert.equal(statusVal.textContent, 'Running')
        for (const [label, msg] of [
          ['Pane title', 'paneTitle 与 title 相同应隐藏'],
          ['Model', '无模型时隐藏模型行'],
          ['Size', '无尺寸时隐藏尺寸行'],
        ] as const) {
          assert.equal((host.textContent ?? '').includes(label), false, msg)
        }
      },
    )
  })

  test('TerminalWorkspaceScreen: active terminal title clicks open popover and hydrates via list; Overview stays non-clickable', async () => {
    const createdAt = Date.UTC(2026, 4, 1, 8, 0, 0)
    const lastActivityAt = Date.UTC(2026, 4, 1, 8, 30, 0)
    const docs: Record<string, unknown> = {
      [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SESSIONS_DOC}`]: {
        items: [
          makeTerminalSession({
            id: 'term-1',
            nodeId: 'gpu-1',
            cwd: '/srv/app',
            title: 'API Server',
            presetId: 'agy',
            model: 'gemini-4-neon-high',
            tmuxSessionName: 'helmx_api_1',
            createdAt,
          }),
        ],
      },
      [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SUMMARY_DOC}`]: {
        attentionCount: 0,
        attentionTone: 'neutral',
        hasWorking: true,
        items: [
          { id: 'term-1', processState: 'running', signalKind: 'working', unreadAttention: false, attachedClients: 1 },
        ],
      },
      [`${TERMINAL_PLUGIN_ID}/${TERMINAL_PRESETS_DOC}`]: { items: [] },
    }

    const harness = createHarness({
      locale: 'zh-CN',
      docs,
      onAction: (actionId) =>
        actionId === 'list'
          ? {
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
          : { ok: true },
    })

    await withMountedTerminal(
      <HostedScreenShell title="终端" multiDocHosted>
        <TerminalWorkspaceScreen
          params={{ id: 'term-1' }}
          inlineDrawer
          wsOptionsOverride={{
            fetchTicket: async () => { throw new Error('offline-test') },
            reconnect: false,
          }}
          xtermCtors={createMinimalXtermCtors()}
        />
      </HostedScreenShell>,
      harness,
      async ({ container: host }) => {
        await actFlush(15)
        const titleGroup = mustQuery(host, '.pane-topbar .pane-title-group')
        assert.ok(titleGroup.querySelector('span.pane-title') === null, '活动终端应隐藏静态标题 span')
        const triggerBtn = mustQuery<HTMLButtonElement>(
          titleGroup,
          'button.pane-title.pane-title-btn[data-testid="screen-title-popover-trigger"]',
          '活动终端顶栏应渲染可点击的标题按钮',
        )
        assert.equal(triggerBtn.textContent, 'API Server')
        assert.equal(harness.actionCalls.filter((c) => c.actionId === 'list').length, 0, '打开标题浮层前不应触发 list 补水')

        await actClick(triggerBtn, 15)
        assert.equal(harness.actionCalls.filter((c) => c.actionId === 'list').length, 1, '打开标题详情浮层后应触发一次 list 补水')

        const popover = mustQuery(document.body, '.pane-title-popover', '点击标题后应渲染 .pane-title-popover')
        const popText = popover.textContent ?? ''
        for (const needle of [
          'API Server', 'term-1', 'gpu-1', '/srv/app', 'Antigravity (agy)',
          'gemini-4-neon-high', 'pnpm test', 'vitest watch', '120 × 36', 'helmx_api_1',
          formatTerminalFullTimestamp(createdAt), formatTerminalFullTimestamp(lastActivityAt),
        ]) {
          assert.ok(popText.includes(needle), `expected popover to include ${needle}`)
        }
        assert.ok(!popText.includes('gpu-box (gpu-1)'), '节点详情应优先展示自定义节点 ID 而非覆盖为主机名')

        const copyIdBtn = mustQuery<HTMLButtonElement>(popover, '[data-testid="terminal-title-popover-copy-id"]')
        const copyCwdBtn = mustQuery<HTMLButtonElement>(popover, '[data-testid="terminal-title-popover-copy-cwd"]')
        const copyTmuxBtn = mustQuery<HTMLButtonElement>(popover, '[data-testid="terminal-title-popover-copy-tmux"]')
        const renameBtn = mustQuery<HTMLButtonElement>(popover, '[data-testid="terminal-title-popover-rename"]')

        const copiedTexts: string[] = []
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { writeText: async (text: string) => { copiedTexts.push(text) } },
        })
        await actClick(copyIdBtn)
        await actClick(copyCwdBtn)
        await actClick(copyTmuxBtn)
        assert.deepEqual(copiedTexts, ['term-1', '/srv/app', 'helmx_api_1'])

        await actClick(renameBtn, 15)
        assert.ok(
          document.body.querySelector('[data-testid="terminal-rename-dialog-input"]') !== null ||
            document.body.querySelector('input[value="API Server"]') !== null,
          '点击标题浮层内的重命名按钮应打开重命名弹窗',
        )
      },
    )

    document.body.innerHTML = ''
    await withMountedTerminal(
      <HostedScreenShell title="终端" multiDocHosted>
        <TerminalWorkspaceScreen params={{}} inlineDrawer xtermCtors={createMinimalXtermCtors()} />
      </HostedScreenShell>,
      harness,
      async ({ container: overviewHost }) => {
        await actFlush(15)
        const overviewTitleGroup = mustQuery(overviewHost, '.pane-topbar .pane-title-group')
        assert.ok(overviewTitleGroup.querySelector('.pane-title-btn') === null, 'Overview 模式下顶栏标题不得可点击')
        const staticTitle = mustQuery(overviewTitleGroup, 'span.pane-title', 'Overview 模式下应保留静态 span.pane-title')
        assert.equal(staticTitle.textContent, '终端总览')
      },
    )
  })
})
