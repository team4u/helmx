/**
 * Happy-DOM tests for `TerminalTitlePopover` and clickable topbar title popover in `TerminalWorkspaceScreen`.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { useCallback, useMemo, useState } from 'react'
import { resetHappyDom } from '@helmx/test-kit/dom'
import { ScreenFrame, ScreenHostContext, type ScreenHostState } from '@helmx/ui'
import {
  actClick, actFlush, createFakeXtermAddonConstructors, createTerminalHostPort as createHarness,
  makeTerminalSession, makeTerminalViewItem, mustQuery, registerTerminalCssStub, withMountedTerminal,
} from './helpers/terminal-test-harness.js'

registerTerminalCssStub()

const {
  BUILTIN_DEFAULT_PRESETS, TERMINAL_PLUGIN_ID, TERMINAL_PRESETS_DOC, TERMINAL_SESSIONS_DOC,
  TERMINAL_SUMMARY_DOC, defaultAgentSignal, formatTerminalFullTimestamp,
} = await import('../src/terminal/client/types.ts')
const { TerminalTitlePopover } = await import('../src/terminal/client/TerminalTitlePopover.tsx')
const { TerminalWorkspaceScreen } = await import('../src/terminal/client/screen.tsx')

const createMinimalXtermCtors = () => createFakeXtermAddonConstructors().ctors

function HostedScreenShell({ title, multiDocHosted = true, children }: { title: string; multiDocHosted?: boolean; children: React.ReactNode }): React.JSX.Element {
  const [headerTitleSlot, setHeaderTitleSlot] = useState<HTMLSpanElement | null>(null)
  const [headerActionsSlot, setHeaderActionsSlot] = useState<HTMLDivElement | null>(null)
  const [toolbarSlot, setToolbarSlot] = useState<HTMLDivElement | null>(null)
  const [titleClaimed, setTitleClaimed] = useState(false)
  const [dynamicTitle, setDynamicTitle] = useState<string | undefined>(undefined)
  const handleClaim = useCallback((claimed: boolean) => setTitleClaimed(claimed), [])
  const resolvedTitle = dynamicTitle?.trim() || title

  const hostState = useMemo<ScreenHostState>(
    () => ({
      hosted: true, active: true, multiDocHosted, headerTitleSlot, headerTitle: resolvedTitle,
      onHeaderTitleClaimChange: handleClaim, headerActionsSlot, toolbarSlot,
      onTabMetaChange: (meta) => { if (meta.title !== undefined) setDynamicTitle(meta.title) },
    }),
    [multiDocHosted, headerTitleSlot, resolvedTitle, handleClaim, headerActionsSlot, toolbarSlot],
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

function assertTextPresence(text: string, present: readonly string[], absent: readonly string[] = []): void {
  for (const needle of present) assert.ok(text.includes(needle), `expected text to include "${needle}"`)
  for (const needle of absent) assert.equal(text.includes(needle), false, `expected text to omit "${needle}"`)
}

afterEach(() => resetHappyDom())

describe('TerminalTitlePopover & topbar title popover', () => {
  test('TerminalTitlePopover renders full metadata rows, status light, warn highlight, and offline note', async () => {
    const createdAt = Date.UTC(2026, 3, 10, 9, 15, 30), lastActivityAt = Date.UTC(2026, 3, 10, 10, 45, 5)
    const terminal = makeTerminalViewItem({
      id: 'term-42', nodeId: 'gpu-1', cwd: '/workspace/helmx', title: 'Claude Refactor', presetId: 'claude',
      model: 'claude-sonnet-4-6', tmuxSessionName: 'helmx_term_42', generation: 2, conversationId: 88,
      createdAt, unreadAttention: true, attachedClients: 2, foregroundCommand: 'claude',
      paneTitle: 'Claude Code — helmx', cols: 140, rows: 42, lastActivityAt, nodeOnline: false,
      agentSignal: { kind: 'needs_attention', source: 'hook', confidence: 'high', summary: 'Approve git push', updatedAt: lastActivityAt },
    })
    await withMountedTerminal(
      <TerminalTitlePopover terminal={terminal} presets={BUILTIN_DEFAULT_PRESETS} nodeNames={new Map([['gpu-1', 'gpu-box']])} />,
      createHarness({ locale: 'zh-CN' }),
      ({ container: host }) => {
        assert.equal(host.querySelector('.pane-title-popover-heading')?.textContent, 'Claude Refactor')
        const meta = mustQuery(host, '.kv-grid.pane-title-popover-meta')
        const statusVal = mustQuery(meta, '.term-title-popover-status')
        assert.ok(statusVal.classList.contains('pane-title-meta-warn') && statusVal.querySelector('.helmx-status-light') !== null)
        assertTextPresence(statusVal.textContent ?? '', ['待确认', 'Approve git push'])
        assertTextPresence(meta.textContent ?? '', [
          'term-42', 'gpu-box (gpu-1)', '离线', '/workspace/helmx', 'Claude Code', 'claude-sonnet-4-6',
          'claude', 'Claude Code — helmx', '140 × 42', 'helmx_term_42', '2', '#88',
          formatTerminalFullTimestamp(createdAt), formatTerminalFullTimestamp(lastActivityAt),
        ])
      },
    )
  })

  test('TerminalTitlePopover omits paneTitle when identical to title and stays calm when idle', async () => {
    const terminal = makeTerminalViewItem({
      id: 'term-idle', cwd: '/home/dev', title: 'zsh', createdAt: 0,
      agentSignal: defaultAgentSignal('unknown'), attachedClients: 0, paneTitle: 'zsh',
    })
    await withMountedTerminal(
      <TerminalTitlePopover terminal={terminal} presets={BUILTIN_DEFAULT_PRESETS} nodeNames={new Map([['local', 'local']])} />,
      createHarness({ locale: 'en' }),
      ({ container: host }) => {
        const statusVal = mustQuery(host, '.term-title-popover-status')
        assert.ok(!statusVal.classList.contains('pane-title-meta-warn') && statusVal.querySelector('.helmx-status-light') === null)
        assert.equal(statusVal.textContent, 'Running')
        assertTextPresence(host.textContent ?? '', [], ['Pane title', 'Model', 'Size'])
      },
    )
  })

  test('TerminalWorkspaceScreen: active terminal title clicks open popover and hydrates via list; Overview stays non-clickable', async () => {
    const createdAt = Date.UTC(2026, 4, 1, 8, 0, 0), lastActivityAt = Date.UTC(2026, 4, 1, 8, 30, 0)
    const harness = createHarness({
      locale: 'zh-CN',
      docs: {
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SESSIONS_DOC}`]: {
          items: [makeTerminalSession({ id: 'term-1', nodeId: 'gpu-1', cwd: '/srv/app', title: 'API Server', presetId: 'agy', model: 'gemini-4-neon-high', tmuxSessionName: 'helmx_api_1', createdAt })],
        },
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SUMMARY_DOC}`]: {
          attentionCount: 0, attentionTone: 'neutral', hasWorking: true,
          items: [{ id: 'term-1', processState: 'running', signalKind: 'working', unreadAttention: false, attachedClients: 1 }],
        },
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_PRESETS_DOC}`]: { items: [] },
      },
      onAction: (actionId) =>
        actionId === 'list'
          ? { items: [{ id: 'term-1', processState: 'running', foregroundCommand: 'pnpm test', paneTitle: 'vitest watch', cols: 120, rows: 36, attachedClients: 3, lastActivityAt, nodeOnline: true, agentSignal: { kind: 'working', source: 'output_heuristic', confidence: 'medium', summary: 'Running tests', updatedAt: lastActivityAt } }] }
          : { ok: true },
    })

    await withMountedTerminal(
      <HostedScreenShell title="终端" multiDocHosted>
        <TerminalWorkspaceScreen
          params={{ id: 'term-1' }} inlineDrawer xtermCtors={createMinimalXtermCtors()}
          wsOptionsOverride={{ fetchTicket: async () => { throw new Error('offline-test') }, reconnect: false }}
        />
      </HostedScreenShell>,
      harness,
      async ({ container: host }) => {
        await actFlush(15)
        const titleGroup = mustQuery(host, '.pane-topbar .pane-title-group')
        assert.ok(titleGroup.querySelector('span.pane-title') === null)
        const triggerBtn = mustQuery<HTMLButtonElement>(titleGroup, 'button.pane-title.pane-title-btn[data-testid="screen-title-popover-trigger"]')
        assert.equal(triggerBtn.textContent, 'API Server')
        assert.equal(harness.actionCalls.filter((c) => c.actionId === 'list').length, 0)

        await actClick(triggerBtn, 15)
        assert.equal(harness.actionCalls.filter((c) => c.actionId === 'list').length, 1)

        const popover = mustQuery(document.body, '.pane-title-popover')
        assertTextPresence(popover.textContent ?? '', [
          'API Server', 'term-1', 'gpu-1', '/srv/app', 'Antigravity (agy)', 'gemini-4-neon-high',
          'pnpm test', 'vitest watch', '120 × 36', 'helmx_api_1',
          formatTerminalFullTimestamp(createdAt), formatTerminalFullTimestamp(lastActivityAt),
        ], ['gpu-box (gpu-1)'])

        const copiedTexts: string[] = []
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { copiedTexts.push(text) } } })
        for (const id of ['copy-id', 'copy-cwd', 'copy-tmux']) await actClick(mustQuery<HTMLButtonElement>(popover, `[data-testid="terminal-title-popover-${id}"]`))
        assert.deepEqual(copiedTexts, ['term-1', '/srv/app', 'helmx_api_1'])

        await actClick(mustQuery<HTMLButtonElement>(popover, '[data-testid="terminal-title-popover-rename"]'), 15)
        assert.ok(document.body.querySelector('[data-testid="terminal-rename-dialog-input"]') !== null || document.body.querySelector('input[value="API Server"]') !== null)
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
        assert.ok(overviewTitleGroup.querySelector('.pane-title-btn') === null)
        assert.equal(mustQuery(overviewTitleGroup, 'span.pane-title').textContent, '终端总览')
      },
    )
  })

  test('split pane (hosted, multiDocHosted: false): header title follows the open terminal instead of the screen name', async () => {
    const harness = createHarness({
      locale: 'zh-CN',
      docs: {
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SESSIONS_DOC}`]: {
          items: [makeTerminalSession({ id: 'term-1', nodeId: 'gpu-1', cwd: '/srv/app', title: 'API Server', presetId: 'agy', model: 'gemini-4-neon-high', tmuxSessionName: 'helmx_api_1', createdAt: 0 })],
        },
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SUMMARY_DOC}`]: {
          attentionCount: 0, attentionTone: 'neutral', hasWorking: true,
          items: [{ id: 'term-1', processState: 'running', signalKind: 'working', unreadAttention: false, attachedClients: 1 }],
        },
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_PRESETS_DOC}`]: { items: [] },
      },
    })

    await withMountedTerminal(
      <HostedScreenShell title="终端" multiDocHosted={false}>
        <TerminalWorkspaceScreen
          params={{ id: 'term-1' }} isSplit inlineDrawer xtermCtors={createMinimalXtermCtors()}
          wsOptionsOverride={{ fetchTicket: async () => { throw new Error('offline-test') }, reconnect: false }}
        />
      </HostedScreenShell>,
      harness,
      async ({ container: host }) => {
        await actFlush(15)
        const titleGroup = mustQuery(host, '.pane-topbar .pane-title-group')
        assert.equal(mustQuery(titleGroup, 'button.pane-title-btn[data-testid="screen-title-popover-trigger"]').textContent, 'API Server')
        assert.ok(host.querySelector('.helmx-tab-strip') === null)
      },
    )
  })
})
