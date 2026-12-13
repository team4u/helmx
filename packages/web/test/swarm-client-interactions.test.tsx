/**
 * builtin:swarm 插件 client 组件 DOM 测试（SwarmToolView / SwarmActiveTray / SwarmBoardReportCard / SwarmBoardWakeupCard）：
 * - 纯模型与 UI 注册测试已拆至 swarm-client-model.test.ts；
 * - SwarmWorkbenchPanel / PeekPopover / 时间观测 DOM 测试已拆至 swarm-client-panel-interactions.test.tsx。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import type { ToolViewProps } from '@helmx/protocol'
import { buildToolViewProps, type ToolTrace } from '../src/conversation/timeline-model.js'
import { actClick, ensureHappyDom } from './helpers/dom-harness.js'
import {
  DEFAULT_SWARM_CONVERSATIONS,
  boardViewFixture,
  convSummary,
  coordinatorIndexFixture,
  createSwarmDomHarness,
  makeBoardGroup,
  makeBoardMember,
  makeBoardPost,
  makeReceiptEntry,
  toolViewProps,
  type SwarmDomHarness,
} from './helpers/swarm-client-harness.js'

ensureHappyDom()

const e = React.createElement
let h: SwarmDomHarness
const coordConv = () => convSummary(50, '主控', { tags: ['swarm-coordinator'] })
const lightOf = (host: HTMLElement) => host.querySelector('.helmx-status-light')
const lightLabelOf = (host: HTMLElement) => lightOf(host)?.querySelector('.helmx-sr-only')?.textContent ?? ''

function stubBoard(board?: Record<string, unknown>, extra?: Parameters<SwarmDomHarness['setStubState']>[0]) {
  h.setStubState({
    docs: { index: coordinatorIndexFixture(), 'board-badges': { byConversation: {} } },
    ...(board ? { sessionDocs: { 'builtin:swarm/board-view/50': board } } : {}),
    ...extra,
  })
}

describe('swarm-client-interactions', () => {
  beforeAll(async () => {
    h = await createSwarmDomHarness()
  })
  afterEach(() => {
    h?.resetDefaultStubs()
  })
  afterAll(() => {
    h?.dispose()
  })

  test('client 入口模块导出契约：除 __helmxClientCss 外全部为 PascalCase 组件函数', () => {
    for (const [exportName, value] of Object.entries(h.rawModule)) {
      if (exportName === '__helmxClientCss') continue
      assert.match(exportName, /^[A-Z]/, `client 入口导出必须为 PascalCase 组件：${exportName}`)
      assert.equal(typeof value, 'function', `导出 ${exportName} 必须为组件函数`)
    }
  })

  test('SwarmToolView：dispatch 完成态点击打开成员会话抽屉，黑板发布行打开工作台面板，有目标行右侧 external-link，无目标行不可点', async () => {
    const spy = h.makeSpyCtx({ conversationId: 50 })

    await h.withMount(
      spy,
      e(
        h.components.SwarmToolView,
        toolViewProps({
          toolName: 'swarm_dispatch_worker',
          input: { name: 'author', prompt: 'Implement token refresh in isolated worktree and post handoff when done' },
          result: 'Dispatched @author (#51) in group grp-live, brief=#1.',
          presentationMeta: { workerConversationId: 51, groupId: 'grp-live', memberName: 'author', seq: 1 },
          durationMs: 4200,
        }),
      ),
      async ({ host }) => {
        const text = host.textContent ?? ''
        for (const re of [/Dispatch member/, /@author/, /#1/, /Implement token refresh/]) assert.match(text, re)
        const dispatchBody = host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
        assert.ok(dispatchBody !== null)
        assert.equal(dispatchBody.closest('.helmx-timeline-row')!.hasAttribute('data-error'), false)
        assert.equal(dispatchBody.closest('.helmx-timeline-row')!.hasAttribute('data-stacked'), false)
        assert.ok(host.querySelector('.helmx-timeline-row-link')?.classList.contains('lucide-external-link') === true)
        const nameParts = (dispatchBody.getAttribute('aria-labelledby') ?? '')
          .split(' ')
          .map((id) => document.getElementById(id)?.textContent ?? '')
        assert.deepEqual(nameParts, [
          'Dispatch member',
          '@author · Implement token refresh in isolated worktree and post handoff when done',
          '#1',
          'Done',
          '4.2s',
        ])
        await actClick(dispatchBody)
        assert.deepEqual(spy.drawerCalls, [51])
        assert.equal(spy.workbenchCalls.length, 0)
      },
    )

    await h.withMount(
      spy,
      e(
        h.components.SwarmToolView,
        toolViewProps({
          toolName: 'swarm_dispatch_worker',
          input: { name: 'author', prompt: 'Fix layout', model: 'zhipu/glm-5.1', effort: 'high' },
          result: 'Dispatched @author (#51).',
          presentationMeta: {
            workerConversationId: 51,
            groupId: 'grp-live',
            memberName: 'author',
            seq: 2,
            model: 'zhipu/glm-5.1',
            effort: 'high',
          },
          durationMs: 1200,
        }),
      ),
      ({ host }) => {
        const row = host.querySelector('.helmx-timeline-row')!
        assert.equal(row.hasAttribute('data-stacked'), true)
        assert.equal(row.querySelector('.helmx-model-badge')?.textContent, 'glm-5.1·high')
      },
    )

    await h.withMount(
      spy,
      e(
        h.components.SwarmToolView,
        toolViewProps({
          callId: 'call-json-only',
          toolName: 'swarm_dispatch_worker',
          input: { name: 'author', prompt: 'Implement auth' },
          result: JSON.stringify({ workerConversationId: 99, groupId: 'grp-json', name: 'author', postSeq: 8 }),
        }),
      ),
      async ({ host }) => {
        assert.doesNotMatch(host.textContent ?? '', /#8/)
        const staticRow = host.querySelector<HTMLElement>('.helmx-timeline-row')!
        assert.ok(staticRow !== null && staticRow.querySelector('button') === null)
        assert.equal(staticRow.getAttribute('aria-expanded'), null)
        assert.equal(staticRow.getAttribute('aria-controls'), null)
        assert.ok(staticRow.querySelector('.helmx-timeline-row-link') === null)
        assert.ok(staticRow.querySelector('.helmx-timeline-row-chevron') === null)
        assert.ok(host.querySelector('details.tool-call-details') === null)
        await actClick(staticRow)
        assert.deepEqual(spy.drawerCalls, [51])
        assert.ok(host.querySelector('details.tool-call-details') === null)
      },
    )

    for (const [props, expected] of [
      [
        toolViewProps({
          callId: 'call-read0',
          toolName: 'swarm_board_read',
          presentationMeta: { groupId: 'grp-live', seq: 0, postCount: 0 },
        }),
        /0 posts/,
      ],
      [
        toolViewProps({
          callId: 'call-abort-noop',
          toolName: 'swarm_abort_worker',
          presentationMeta: { workerConversationId: 51, memberName: 'author', aborted: false },
        }),
        /not running/,
      ],
      [
        toolViewProps({
          callId: 'call-close-retained',
          toolName: 'swarm_close_group',
          presentationMeta: { groupId: 'grp-live', retainedCount: 2 },
        }),
        /2 branches kept for merge/,
      ],
    ] as const) {
      await h.withMount(spy, e(h.components.SwarmToolView, props), ({ host }) => {
        assert.match(host.textContent ?? '', expected)
      })
    }

    await h.withMount(
      spy,
      e(
        h.components.SwarmToolView,
        toolViewProps({
          callId: 'call-2',
          toolName: 'swarm_board_post',
          input: { to: ['verifier'], kind: 'handoff', body: 'Token refresh implemented, ready for review.' },
          result: 'Posted #2 [handoff] -> verifier (wake=true).',
          presentationMeta: { groupId: 'grp-live', postKind: 'handoff', seq: 2 },
        }),
      ),
      async ({ host }) => {
        const text = host.textContent ?? ''
        for (const re of [/Handoff/, /-> @verifier/, /ready for review/, /#2/]) assert.match(text, re)
        assert.ok(host.querySelector('.helmx-timeline-row-link.lucide-external-link') !== null)
        await actClick(host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!)
        assert.deepEqual(spy.workbenchCalls, ['groups'])
        assert.deepEqual(spy.workbenchParamCalls, [{ groupId: 'grp-live', postSeq: 2 }])
      },
    )

    await h.withMount(
      spy,
      e(
        h.components.SwarmToolView,
        toolViewProps({
          callId: 'call-3',
          toolName: 'swarm_abort_worker',
          input: { groupId: 'grp-live', name: 'someone-new' },
          status: 'running',
          startedAt: 1000,
        }),
      ),
      async ({ host }) => {
        const staticRow = host.querySelector<HTMLElement>('.helmx-timeline-row')!
        assert.ok(staticRow !== null && staticRow.getAttribute('aria-expanded') === null)
        assert.match(host.textContent ?? '', /Abort member/)
        assert.ok(host.querySelector('.helmx-timeline-row button') === null)
        await actClick(staticRow)
        assert.ok(host.querySelector('details.tool-call-details') === null)
        assert.deepEqual(spy.drawerCalls, [51])
        assert.equal(spy.workbenchCalls.length, 1)
      },
    )
    assert.deepEqual(spy.actionCalls.map((c) => c.actionId), [])
  })

  test('SwarmToolView：错误态如实展示错误首行与状态灯，zh-CN 显示自然中文摘要', async () => {
    await h.withMount(
      h.makeSpyCtx({ conversationId: 50 }),
      e(
        h.components.SwarmToolView,
        toolViewProps({
          callId: 'call-e1',
          toolName: 'swarm_close_group',
          input: { groupId: 'grp-live' },
          status: 'error',
          result: 'swarm_worktree_unmerged: author worktree has 3 unmerged commits\nresolve or keepWorktree',
        }),
      ),
      ({ host }) => {
        const text = host.textContent ?? ''
        assert.match(text, /Close swarm group/)
        assert.match(text, /swarm_worktree_unmerged: author worktree has 3 unmerged commits/)
        assert.doesNotMatch(text, /resolve or keepWorktree/)
        assert.ok(host.querySelector('.helmx-timeline-row[data-error]') !== null)
        assert.equal(host.querySelectorAll('.helmx-status-light').length, 1)
        assert.equal(lightOf(host)?.getAttribute('data-tone'), 'failed')
        assert.equal(lightLabelOf(host), 'Failed')
      },
    )

    await h.withMount(
      h.makeSpyCtx({ conversationId: 50, locale: 'zh-CN' }),
      e(
        h.components.SwarmToolView,
        toolViewProps({
          callId: 'call-e2',
          toolName: 'swarm_board_post',
          input: { to: ['coordinator'], kind: 'blocker', body: '集成环境不可用，等待基础设施恢复。' },
        }),
      ),
      ({ host }) => {
        assert.match(host.textContent ?? '', /黑板发布/)
        assert.match(host.textContent ?? '', /受阻/)
      },
      DEFAULT_SWARM_CONVERSATIONS,
    )
  })

  test('SwarmToolView：status=done+isError=true 与 status=error 同判失败（失败灯、错误样式、错误首行优先），非字符串 result 不编造诊断，running/done 不回归', async () => {
    const spy = h.makeSpyCtx({ conversationId: 50 })
    const trace: ToolTrace = {
      key: 'tool:call-e3',
      callId: 'call-e3',
      toolName: 'swarm_dispatch_worker',
      input: { name: 'author', prompt: 'Implement token refresh in isolated worktree' },
      status: 'done',
      isError: true,
      resultText: '\n   \nswarm_node_offline: node code2 is offline (409)\nretry after the node reconnects',
      durationMs: 1500,
      presentationMeta: { groupId: 'grp-live', workerConversationId: 51, memberName: 'author' },
    }
    const doneErrorProps = buildToolViewProps(trace, 50)
    assert.equal(doneErrorProps.status, 'done')
    assert.equal(doneErrorProps.isError, true)

    await h.withMount(spy, e(h.components.SwarmToolView, doneErrorProps), async ({ host }) => {
      const row = host.querySelector<HTMLElement>('.helmx-timeline-row')!
      assert.ok(row.hasAttribute('data-error'))
      assert.equal(lightOf(host)?.getAttribute('data-tone'), 'failed')
      assert.equal(lightLabelOf(host), 'Failed')
      const summary = host.querySelector('.helmx-timeline-row-summary')!
      assert.ok(row.querySelector('[data-error]') === null)
      const firstLine = 'swarm_node_offline: node code2 is offline (409)'
      assert.equal(summary.textContent, firstLine)
      assert.equal(summary.getAttribute('title'), firstLine)
      assert.doesNotMatch(host.textContent ?? '', /Implement token refresh/)
      assert.match(host.textContent ?? '', /1\.5s/)
      const btn = host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
      const nameParts = (btn.getAttribute('aria-labelledby') ?? '')
        .split(' ')
        .map((id) => document.getElementById(id)?.textContent ?? '')
      assert.deepEqual(nameParts, ['Dispatch member', firstLine, 'Failed', '1.5s'])
      await actClick(btn)
      assert.deepEqual(spy.drawerCalls, [51])
    })

    for (const [label, result, status] of [
      ['missing', undefined, 'error'],
      ['object', { code: 'swarm_worktree_unmerged' }, 'done'],
      ['array', ['swarm_worktree_unmerged'], 'done'],
    ] as Array<[string, undefined | Record<string, unknown> | unknown[], 'done' | 'error']>) {
      await h.withMount(
        spy,
        e(
          h.components.SwarmToolView,
          toolViewProps({
            callId: `call-e-ns-${label}`,
            toolName: 'swarm_abort_worker',
            input: { name: 'author' },
            status,
            isError: true,
            presentationMeta: { workerConversationId: 51, memberName: 'author' },
            ...(result !== undefined ? { result } : {}),
          }),
        ),
        ({ host }) => {
          assert.equal(lightOf(host)?.getAttribute('data-tone'), 'failed', label)
          assert.equal(lightLabelOf(host), 'Failed', label)
          assert.equal(
            host.querySelector('.helmx-timeline-row[data-error] .helmx-timeline-row-summary')?.textContent,
            '@author',
          )
          assert.doesNotMatch(host.textContent ?? '', /swarm_worktree_unmerged|object|"code"/)
        },
      )
    }

    const regressions: Array<[ToolViewProps, string, string]> = [
      [
        toolViewProps({
          callId: 'call-ok-done',
          toolName: 'swarm_board_post',
          input: { to: ['verifier'], kind: 'handoff', body: 'Token refresh implemented.' },
          result: 'Posted #2 [handoff] -> verifier (wake=true).',
          presentationMeta: { groupId: 'grp-live', postKind: 'handoff', seq: 2 },
          isError: false,
          durationMs: 4200,
        }),
        'done',
        'Done',
      ],
      [
        toolViewProps({
          callId: 'call-ok-running',
          toolName: 'swarm_abort_worker',
          input: { groupId: 'grp-live', name: 'someone-new' },
          status: 'running',
          startedAt: 1000,
        }),
        'working',
        'Running',
      ],
    ]
    for (const [props, tone, label] of regressions) {
      await h.withMount(spy, e(h.components.SwarmToolView, props), ({ host }) => {
        assert.equal(lightOf(host)?.getAttribute('data-tone'), tone)
        assert.equal(lightLabelOf(host), label)
        assert.ok(host.querySelector('.helmx-timeline-row[data-error]') === null)
        assert.ok(host.textContent?.includes(label) === true)
      })
    }
    assert.deepEqual(spy.drawerCalls, [51])

    await h.withMount(
      h.makeSpyCtx({ conversationId: 50, locale: 'zh-CN' }),
      e(
        h.components.SwarmToolView,
        toolViewProps({
          callId: 'call-e-zh',
          toolName: 'swarm_close_group',
          input: { groupId: 'grp-live' },
          status: 'done',
          isError: true,
          result: 'swarm_worktree_unmerged: author worktree has 3 unmerged commits\nresolve or keepWorktree',
          durationMs: 300,
        }),
      ),
      ({ host }) => {
        const text = host.textContent ?? ''
        assert.match(text, /结单协同编组/)
        assert.equal(lightOf(host)?.getAttribute('data-tone'), 'failed')
        assert.equal(lightLabelOf(host), '失败')
        assert.equal(
          host.querySelector('.helmx-timeline-row[data-error] .helmx-timeline-row-summary')?.textContent,
          'swarm_worktree_unmerged: author worktree has 3 unmerged commits',
        )
        assert.doesNotMatch(text, /resolve or keepWorktree/)
        assert.match(text, /300ms/)
        assert.ok(host.querySelector('.helmx-timeline-row[data-error] button.helmx-timeline-row-body') !== null)
      },
      DEFAULT_SWARM_CONVERSATIONS,
    )
  })

  test('SwarmToolView/ActiveTray/Panel DOM 抽查：按组过滤 @member、消费 live.tools 与已归档成员回退', async () => {
    h.setStubState({
      docs: {
        index: {
          workers: [
            {
              conversationId: 901,
              coordinatorConversationId: 900,
              profileId: 'coder',
              groupId: 'grp-other',
              name: 'author',
              createdAt: 1,
            },
            {
              conversationId: 51,
              coordinatorConversationId: 50,
              profileId: 'coder',
              groupId: 'grp-live',
              name: 'author',
              createdAt: 2,
            },
          ],
          groups: [],
        },
        'board-badges': { byConversation: {} },
      },
    })

    for (const props of [
      toolViewProps({
        toolName: 'swarm_inspect_worker',
        input: { groupId: 'grp-live', name: 'author' },
        result: 'Member @author (#51)',
        presentationMeta: { groupId: 'grp-live', workerConversationId: 51, memberName: 'author' },
      }),
      toolViewProps({
        toolName: 'swarm_inspect_worker',
        input: { groupId: 'grp-live', name: 'author' },
        status: 'running',
        presentationMeta: { groupId: 'grp-live', memberName: 'author' },
      }),
    ]) {
      const tvSpy = h.makeSpyCtx({ conversationId: 50 })
      await h.withMount(tvSpy, e(h.components.SwarmToolView, props), async ({ host }) => {
        const btn = host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
        assert.ok(btn.closest('.helmx-timeline-row') !== null)
        await actClick(btn)
        assert.deepEqual(tvSpy.drawerCalls, [51])
      })
    }

    stubBoard(boardViewFixture(), {
      conversationLives: {
        52: {
          conversationId: 52,
          text: '',
          tools: [{ callId: 'c1', toolName: 'bash', input: { command: 'pnpm test:unit' }, status: 'running' }],
          updatedAt: Date.now(),
        },
      },
    })
    await h.withMount(
      h.makeSpyCtx({ conversationId: 50 }),
      e(h.components.SwarmActiveTray, { conversation: coordConv() }),
      async ({ host }) => {
        assert.match(host.textContent ?? '', /pnpm test:unit/)
        await actClick(host.querySelector<HTMLButtonElement>('.sw-tray-bar-toggle')!)
        assert.match(host.querySelector('.sw-tray-row-live')?.textContent ?? '', /bash: pnpm test:unit/)
      },
    )

    const evictedBoard = boardViewFixture({ group: makeBoardGroup({ id: 'grp-evicted', status: 'closed' }) })
    h.setStubState({
      docs: { index: { workers: [], groups: [] }, 'board-badges': { byConversation: {} } },
      sessionDocs: {},
    })
    const calls: Array<{ actionId: string; input: unknown }> = []
    await h.withMount(
      h.makeSpyCtx({
        conversationId: 52,
        callAction: async (actionId, input) => {
          calls.push({ actionId, input })
          if (actionId === 'board_status') return evictedBoard
          if (actionId === 'board_read') return { groupId: 'grp-evicted', headSeq: 3, posts: evictedBoard['posts'] }
          return {}
        },
      }),
      e(h.components.SwarmWorkbenchPanel, {
        conversation: convSummary(52, 'verifier archived', { tags: ['swarm-worker-archived'] }),
      }),
      async ({ host }) => {
        assert.match(host.textContent ?? '', /Completed/)
        assert.match(host.textContent ?? '', /helmx\/author/)
        assert.deepEqual(calls, [{ actionId: 'board_status', input: {} }])
        await actClick(host.querySelector<HTMLButtonElement>('.sw-panel-history-toggle')!)
        assert.deepEqual(calls[1], { actionId: 'board_read', input: { groupId: 'grp-evicted', limit: 200 } })
      },
    )
  })

  test('SwarmActiveTray：无活跃事项返回 null；working/blocked 成员渲染 HUD 与可展开行，行内零中止按钮防误触', async () => {
    stubBoard()
    await h.withMount(h.makeSpyCtx({ conversationId: 50 }), e(
      h.components.SwarmActiveTray,
      { conversation: coordConv() },
    ), ({ host }) => {
      assert.equal(host.textContent ?? '', '')
    })

    stubBoard(boardViewFixture())
    const coordSpy = h.makeSpyCtx({ conversationId: 50 })
    await h.withMount(coordSpy, e(h.components.SwarmActiveTray, { conversation: coordConv() }), async ({ host }) => {
      const text = host.textContent ?? ''
      assert.match(text, /1 working/)
      assert.match(text, /1\/2 delivered/)
      assert.match(text, /handoff/i)
      const toggle = host.querySelector<HTMLButtonElement>('.sw-tray-bar-toggle')!
      assert.equal(toggle.getAttribute('aria-expanded'), 'false')
      await actClick(toggle)
      const row = host.querySelector<HTMLButtonElement>('.sw-tray-row-main')!
      assert.match(host.textContent ?? '', /@verifier/)
      assert.ok(host.querySelector('.dock-tray-row-id') === null)
      assert.doesNotMatch(row.textContent ?? '', /#52/)
      await actClick(row)
      assert.deepEqual(coordSpy.drawerCalls, [52])
      assert.ok(host.querySelector('.sw-tray-row-actions .dock-tray-row-abort') === null)
    })

    await h.withMount(
      h.makeSpyCtx({ conversationId: 51 }),
      e(h.components.SwarmActiveTray, { conversation: convSummary(51, 'author', { tags: ['swarm-worker'] }) }),
      ({ host, subscribedSessionKeys }) => {
        assert.equal(host.textContent ?? '', '')
        assert.ok(host.querySelector('.sw-tray') === null)
        assert.ok(host.querySelector('.sw-tray-workbench') === null)
        assert.deepEqual(subscribedSessionKeys, [])
      },
    )

    const blockedFixture = boardViewFixture()
    ;(blockedFixture['members'] as Array<{ liveState: string }>)[1]!.liveState = 'blocked'
    stubBoard(blockedFixture)
    const blockedSpy = h.makeSpyCtx({ conversationId: 50 })
    await h.withMount(blockedSpy, e(h.components.SwarmActiveTray, { conversation: coordConv() }), async ({ host }) => {
      assert.match(host.textContent ?? '', /1 blocked/)
      await actClick(host.querySelector<HTMLButtonElement>('.sw-tray-bar-toggle')!)
      assert.ok(host.querySelector('.sw-tray-row-actions .dock-tray-row-abort') === null)
      await actClick(host.querySelector<HTMLButtonElement>('.sw-tray-row-main')!)
      assert.deepEqual(blockedSpy.drawerCalls, [52])
    })

    for (const fixture of [
      (() => {
        const q = boardViewFixture()
        for (const m of q['members'] as Array<{ liveState: string }>) m.liveState = 'idle'
        return q
      })(),
      boardViewFixture({ group: makeBoardGroup({ status: 'closed' }) }),
    ]) {
      stubBoard(fixture)
      await h.withMount(h.makeSpyCtx({ conversationId: 50 }), e(
        h.components.SwarmActiveTray,
        { conversation: coordConv() },
      ), ({ host }) => {
        assert.equal(host.textContent ?? '', '')
      })
    }
  })

  test('SwarmActiveTray：12 名并发成员展开后按 ID 固定顺序全量渲染（不置顶 blocked）、去 #ID、耗时常显、无误触中止按钮且第 12 名成员可跳转', async () => {
    const T0 = 1_700_000_000_000
    const NOW = T0 + 95_000
    const members = Array.from({ length: 12 }, (_, idx) => {
      const n = String(idx + 1).padStart(2, '0')
      const isBlocked = idx === 4
      return makeBoardMember(`worker-${n}`, 101 + idx, {
        isolation: 'worktree',
        cwd: `/repo-wt/worker-${n}`,
        worktreeId: `local:/repo-wt/worker-${n}`,
        createdAt: T0 + idx * 1000,
        liveState: isBlocked ? 'blocked' : 'working',
        runStartedAt: NOW - (idx + 5) * 1000,
        ...(isBlocked ? { pendingAskSince: NOW - 15_000 } : {}),
        turnCount: 0,
      })
    })
    const conversations = [
      coordConv(),
      ...members.map((m, idx) =>
        convSummary(m['conversationId'] as number, m['name'] as string, {
          tags: ['swarm-worker'],
          status: idx === 4 ? 'blocked' : 'working',
          doing: `handling slice ${idx + 1}`,
          runStartedAt: m['runStartedAt'] as number,
          ...(idx === 4 ? { pendingAskCount: 1, pendingAskSince: NOW - 15_000 } : {}),
        }),
      ),
    ]
    stubBoard(
      boardViewFixture({
        group: makeBoardGroup({ title: '12 并发协同组', activeWorkerCount: 12, headSeq: 1, createdAt: T0, updatedAt: NOW }),
        members: [...members].reverse(),
        posts: [],
        activeWorkingMembers: members.map((m) => m['name']),
      }),
    )

    const traySpy = h.makeSpyCtx({ conversationId: 50 })
    await h.withMount(
      traySpy,
      e(h.components.SwarmActiveTray, { conversation: coordConv() }),
      async ({ host }) => {
        assert.match(host.querySelector('.sw-tray-frontline')?.textContent ?? '', /Awaiting approval: handling slice 5/)
        await actClick(host.querySelector<HTMLButtonElement>('.sw-tray-bar-toggle')!)
        const rows = [...host.querySelectorAll<HTMLElement>('.sw-tray-row')]
        assert.equal(rows.length, 12)
        assert.equal(host.querySelectorAll('.dock-tray-row-id').length, 0)

        for (const [idx, row] of rows.entries()) {
          assert.match(row.textContent ?? '', new RegExp(`@worker-${String(idx + 1).padStart(2, '0')}`))
          const main = row.querySelector<HTMLElement>('.sw-tray-row-main')!
          assert.ok(main !== null && main.querySelector('.sw-tray-row-live') !== null && main.querySelector('.sw-tray-row-elapsed') !== null)
          assert.ok(row.querySelector('.sw-tray-row-actions .dock-tray-row-abort') === null)
          const children = [...main.children]
          assert.ok(
            children.findIndex((el) => el.classList.contains('sw-tray-row-elapsed')) >
              children.findIndex((el) => el.classList.contains('sw-tray-row-live')),
          )
        }
        assert.ok(rows[4]!.querySelector('.sw-tray-row-elapsed-warn') !== null)
        assert.ok(rows[0]!.querySelector('.sw-tray-row-elapsed-warn') === null)
        assert.match(rows[11]!.textContent ?? '', /@worker-12/)
        await actClick(rows[11]!.querySelector<HTMLButtonElement>('.sw-tray-row-main')!)
        assert.deepEqual(traySpy.drawerCalls, [112])
      },
      conversations,
      { serverNowMs: NOW },
    )
  })

  test('SwarmBoardReportCard：26px 单行轨迹与左侧 chevron 原地折叠展开、MarkdownView 渲染、活跃成员页脚与右侧跳转工作台', async () => {
    const spy = h.makeSpyCtx({ conversationId: 50 })
    const enEntry = makeReceiptEntry('e-10', {
      fromSeq: 5,
      toSeq: 5,
      postCount: 1,
      activeWorkingMembers: ['slow'],
      posts: [
        makeBoardPost(5, {
          from: 'fast',
          to: ['coordinator'],
          kind: 'done',
          refs: [2],
          body: '**Fast slice** ready with `auth.ts` patch.',
          worktreeSnapshot: {
            worktreeId: 'wt-fast',
            branch: 'helmx/fast',
            commitsAhead: 1,
            dirtyCount: 0,
            changedFilesPreview: ['src/auth.ts'],
          },
          createdAt: 1_700_000_009_000,
        }),
      ],
    })

    await h.withMount(spy, e(
      h.components.SwarmBoardReportCard,
      { conversationId: 50, entry: enEntry },
    ), async ({ host }) => {
      const headerText = host.textContent ?? ''
      for (const re of [/Board message/, /Delivered/, /@fast/, /Fast slice/]) assert.match(headerText, re)
      assert.doesNotMatch(headerText, /Swarm report|协同汇总/)
      assert.doesNotMatch(headerText, /Still working/)
      assert.ok(host.querySelector('.sw-receipt-pill') === null)
      assert.ok(host.querySelector('.helmx-timeline-row[data-error]') === null)

      const toggleBtn = host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-disclosure')!
      const navBtn = host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
      assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false')
      const firstSvg = toggleBtn.querySelector('.helmx-timeline-row-leading')?.firstElementChild
      assert.ok(firstSvg?.classList.contains('helmx-timeline-row-chevron') && firstSvg.classList.contains('lucide-chevron-right'))
      assert.equal(navBtn.getAttribute('aria-expanded'), null)
      assert.equal(toggleBtn.contains(navBtn) || navBtn.contains(toggleBtn), false)
      assert.ok(host.querySelector('.helmx-timeline-row-actions') === null)

      const bodyWrap = host.querySelector<HTMLElement>(`#${CSS.escape(toggleBtn.getAttribute('aria-controls')!)}`)!
      assert.ok(bodyWrap.hasAttribute('hidden'))
      assert.ok(host.querySelector('.sw-receipt-expanded') === null)

      await actClick(toggleBtn)
      assert.equal(toggleBtn.getAttribute('aria-expanded'), 'true')
      assert.ok(toggleBtn.querySelector('.helmx-timeline-row-chevron')?.classList.contains('lucide-chevron-down'))
      assert.equal(bodyWrap.hasAttribute('hidden'), false)

      const expanded = host.querySelector<HTMLElement>('.sw-receipt-expanded')!
      const mdBody = expanded.querySelector<HTMLElement>('.sw-receipt-post-md')!
      assert.equal(mdBody.querySelector('strong')?.textContent, 'Fast slice')
      assert.equal(mdBody.querySelector('code')?.textContent, 'auth.ts')
      assert.match(expanded.querySelector('.sw-panel-post-worktree')?.textContent ?? '', /helmx\/fast/)
      assert.match(expanded.querySelector('.sw-receipt-post-refs')?.textContent ?? '', /#2/)
      assert.match(expanded.querySelector('.sw-receipt-active-footer')?.textContent ?? '', /Still working: @slow/)
      assert.doesNotMatch(expanded.textContent ?? '', /No wake|Woke/)

      assert.ok(navBtn.querySelector('.lucide-external-link') !== null)
      await actClick(navBtn)
      assert.deepEqual(spy.workbenchCalls, ['groups'])
      assert.deepEqual(spy.workbenchParamCalls, [{ groupId: 'grp-live', postSeq: 5 }])
    })

    const zhEntry = makeReceiptEntry('e-10-zh', {
      fromSeq: 5,
      toSeq: 5,
      postCount: 1,
      activeWorkingMembers: ['slow'],
      posts: [makeBoardPost(
        5,
        { from: 'fast', to: ['coordinator'], kind: 'review', body: '请主控确认接口签名。', createdAt: 1_700_000_009_000 },
      )],
    })
    await h.withMount(
      h.makeSpyCtx({ conversationId: 50, locale: 'zh-CN' }),
      e(h.components.SwarmBoardReportCard, { conversationId: 50, entry: zhEntry }),
      async ({ host }) => {
        assert.match(host.textContent ?? '', /看板消息/)
        assert.doesNotMatch(host.textContent ?? '', /协同汇总/)
        assert.match(host.textContent ?? '', /审阅/)
        await actClick(host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-disclosure')!)
        assert.match(host.querySelector('.sw-receipt-active-footer')?.textContent ?? '', /仍在执行：@slow/)
      },
    )
  })

  test('SwarmBoardReportCard：blocker/stall 默认折叠并保留错误样式、多条合并截断、idleCatchup 与空回执回退', async () => {
    await h.withMount(
      h.makeSpyCtx({ conversationId: 50, locale: 'zh-CN' }),
      e(h.components.SwarmBoardReportCard, {
        conversationId: 50,
        entry: makeReceiptEntry('e-blk', {
          fromSeq: 4,
          toSeq: 5,
          postCount: 2,
          activeWorkingMembers: [],
          posts: [
            makeBoardPost(
              4,
              { to: ['coordinator'], kind: 'blocker', body: 'Integration DB unreachable.', createdAt: 1000 },
            ),
            makeBoardPost(
              5,
              {
                from: 'verifier',
                to: ['coordinator'],
                kind: 'comment',
                wake: false,
                body: 'Standing by.',
                createdAt: 1100,
              },
            ),
          ],
        }),
      }),
      async ({ host }) => {
        assert.ok(host.querySelector('.helmx-timeline-row[data-error]') !== null)
        const toggle = host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-disclosure')!
        assert.equal(toggle.getAttribute('aria-expanded'), 'false')
        assert.ok(host.querySelector('.sw-receipt-expanded') === null)
        assert.match(host.querySelector('.helmx-timeline-row-badges')?.textContent ?? '', /受阻/)
        assert.match(host.querySelector('.helmx-timeline-row-secondary')?.textContent ?? '', /@author/)
        assert.match(host.textContent ?? '', /2 条/)
        await actClick(toggle)
        assert.equal(toggle.getAttribute('aria-expanded'), 'true')
        assert.match(host.querySelector('.sw-receipt-expanded')?.textContent ?? '', /Integration DB unreachable\./)
      },
    )

    await h.withMount(
      h.makeSpyCtx({ conversationId: 50 }),
      e(h.components.SwarmBoardReportCard, {
        conversationId: 50,
        entry: makeReceiptEntry('e-stall', {
          fromSeq: 6,
          toSeq: 6,
          postCount: 1,
          posts: [makeBoardPost(
            6,
            {
              from: 'system',
              to: ['coordinator'],
              kind: 'stall',
              refs: [5],
              body: 'All workers idle without wake.',
              createdAt: 1200,
            },
          )],
        }),
      }),
      ({ host }) => {
        assert.equal(host.querySelector('button.helmx-timeline-row-disclosure')?.getAttribute('aria-expanded'), 'false')
        assert.ok(host.querySelector('.sw-receipt-expanded') === null)
        assert.ok(host.querySelector('.helmx-timeline-row[data-error]') === null)
      },
    )

    await h.withMount(
      h.makeSpyCtx({ conversationId: 50, locale: 'zh-CN' }),
      e(h.components.SwarmBoardReportCard, {
        conversationId: 50,
        entry: makeReceiptEntry('e-trunc', {
          fromSeq: 1,
          toSeq: 22,
          postCount: 22,
          truncatedPostsCount: 2,
          idleCatchup: true,
          posts: [makeBoardPost(
            22,
            {
              from: 'slow',
              to: ['coordinator'],
              kind: 'done',
              wake: false,
              body: 'Long truncated content…',
              bodyTruncated: true,
              createdAt: 1_700_000_019_000,
            },
          )],
        }),
      }),
      async ({ host }) => {
        assert.match(host.textContent ?? '', /全员空闲/)
        assert.match(host.textContent ?? '', /22 条/)
        await actClick(host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-disclosure')!)
        const expText = host.querySelector('.sw-receipt-expanded')?.textContent ?? ''
        assert.match(expText, /已省略更早的 2 条消息，可打开工作台查看完整记录/)
        assert.match(expText, /正文已截断，可打开工作台查看全文/)
        assert.match(expText, /未唤醒/)
      },
    )

    await h.withMount(
      h.makeSpyCtx({ conversationId: 50 }),
      e(h.components.SwarmBoardReportCard, {
        conversationId: 50,
        entry: makeReceiptEntry('e-empty', { fromSeq: 8, toSeq: 8, postCount: 1 }),
      }),
      async ({ host }) => {
        await actClick(host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-disclosure')!)
        assert.match(host.querySelector('.sw-receipt-expanded')?.textContent ?? '', /No board post details recorded\./)
      },
    )
  })

  test('SwarmBoardWakeupCard：成员唤醒折叠轨迹卡原地展开交接正文并支持跳转工作台', async () => {
    const wakeupSpy = h.makeSpyCtx({ conversationId: 52 })
    const entry = makeReceiptEntry('e-w1', {
      renderer: 'swarm:board-wakeup',
      workerName: 'verifier',
      fromSeq: 2,
      toSeq: 3,
      postCount: 2,
      posts: [
        makeBoardPost(2, {
          refs: [1],
          body: 'Ready for verification on **auth refresh**.',
          worktreeSnapshot: {
            worktreeId: 'wt-author',
            branch: 'helmx/author',
            commitsAhead: 2,
            dirtyCount: 0,
            changedFilesPreview: ['src/auth.ts'],
          },
          createdAt: 1_700_000_028_000,
        }),
        makeBoardPost(
          3,
          { kind: 'comment', refs: [2], body: 'Please also check edge timeout.', createdAt: 1_700_000_029_000 },
        ),
      ],
    })
    await h.withMount(wakeupSpy, e(
      h.components.SwarmBoardWakeupCard,
      { conversationId: 52, entry },
    ), async ({ host }) => {
      const headerText = host.textContent ?? ''
      assert.match(headerText, /Swarm wakeup/)
      assert.match(headerText, /@author -> @verifier/)
      assert.match(headerText, /2 posts/)
      assert.ok(host.querySelector('.sw-receipt-pill') === null)
      const toggle = host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-disclosure')!
      assert.equal(toggle.getAttribute('aria-expanded'), 'false')
      await actClick(toggle)
      assert.equal(toggle.getAttribute('aria-expanded'), 'true')
      const postEls = host.querySelectorAll('.sw-receipt-expanded .sw-receipt-post')
      assert.equal(postEls.length, 2)
      assert.match(
        postEls[0]!.querySelector('.sw-receipt-post-md')?.textContent ?? '',
        /Ready for verification on auth refresh\./,
      )
      assert.doesNotMatch(postEls[0]!.querySelector('.sw-receipt-post-head')?.textContent ?? '', /Woke|No wake/)
      assert.match(postEls[0]!.querySelector('.sw-panel-post-worktree')?.textContent ?? '', /helmx\/author/)
      assert.match(postEls[1]!.querySelector('.sw-receipt-post-head')?.textContent ?? '', /Woke/)

      await actClick(host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!)
      assert.deepEqual(wakeupSpy.workbenchCalls, ['groups'])
      assert.deepEqual(wakeupSpy.workbenchParamCalls, [{ groupId: 'grp-live', postSeq: 3 }])
    })
  })

  test('SwarmBoardReportCard：多条目合并后默认折叠展示多成员徽章/类型计数/seq范围，展开可直达成员抽屉，含 blocker 同样默认折叠并保留错误样式', async () => {
    h.setStubState({ docs: { index: coordinatorIndexFixture() } })
    const entry1 = makeReceiptEntry('e-rep-1', {
      fromSeq: 1,
      toSeq: 2,
      postCount: 2,
      posts: [
        makeBoardPost(
          1,
          { to: ['coordinator'], kind: 'done', body: 'Implementation done.', createdAt: 1_700_000_001_000 },
        ),
        makeBoardPost(
          2,
          {
            from: 'verifier',
            to: ['coordinator'],
            kind: 'review',
            wake: false,
            refs: [1],
            body: 'Looks clean.',
            createdAt: 1_700_000_002_000,
          },
        ),
      ],
    })
    const entry2 = makeReceiptEntry('e-rep-2', {
      fromSeq: 3,
      toSeq: 3,
      postCount: 1,
      posts: [makeBoardPost(
        3,
        { to: ['coordinator'], kind: 'done', refs: [2], body: 'Followup complete.', createdAt: 1_700_000_003_000 },
      )],
    })

    const aggSpy = h.makeSpyCtx({ conversationId: 50 })
    await h.withMount(
      aggSpy,
      e(h.components.SwarmBoardReportCard, { conversationId: 50, entry: entry1, entries: [entry1, entry2] }),
      async ({ host }) => {
        const toggle = host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-disclosure')!
        assert.equal(toggle.getAttribute('aria-expanded'), 'false')
        assert.deepEqual(
          [...host.querySelectorAll('.helmx-timeline-row-secondary .badge')].map((el) => el.textContent ?? ''),
          ['@author', '@verifier'],
        )
        assert.match(host.querySelector('.helmx-timeline-row-badges')?.textContent ?? '', /Delivered ×2/)
        assert.match(host.querySelector('.helmx-timeline-row-trailing')?.textContent ?? '', /#1–#3/)
        assert.match(host.textContent ?? '', /3 posts/)

        await actClick(toggle)
        assert.equal(toggle.getAttribute('aria-expanded'), 'true')
        const memberBtns = [...host.querySelectorAll<HTMLButtonElement>('.sw-receipt-member-btn')]
        assert.equal(memberBtns.length, 3)
        await actClick(memberBtns[1]!)
        assert.deepEqual(aggSpy.drawerCalls, [52])
      },
    )

    const blockerEntry = makeReceiptEntry('e-rep-block', {
      fromSeq: 4,
      toSeq: 4,
      postCount: 1,
      posts: [makeBoardPost(
        4,
        {
          from: 'verifier',
          to: ['coordinator'],
          kind: 'blocker',
          refs: [3],
          body: 'Tests failed.',
          createdAt: 1_700_000_004_000,
        },
      )],
    })
    await h.withMount(
      h.makeSpyCtx({ conversationId: 50, locale: 'zh-CN' }),
      e(h.components.SwarmBoardReportCard, { conversationId: 50, entry: entry1, entries: [entry1, blockerEntry] }),
      ({ host }) => {
        assert.equal(host.querySelector('button.helmx-timeline-row-disclosure')?.getAttribute('aria-expanded'), 'false')
        assert.ok(host.querySelector('.sw-receipt-expanded') === null)
        assert.ok(host.querySelector('.helmx-timeline-row[data-error]') !== null)
        assert.equal(host.querySelector('.helmx-timeline-row-badges .badge')?.textContent, '受阻')
      },
    )
  })

  test('SwarmSilentExitNudgeCard：默认收起显示看板回帖提醒，展开显示清晰说明（不裸露 XML 标签）并可跳工作台', async () => {
    const nudgeEntry = makeReceiptEntry(
      'e-nudge-1',
      { renderer: 'swarm:silent-exit-nudge', workerName: 'author', taskSeq: 2 },
      {
        id: 'swarm-nudge:grp-live:author:2',
        origin: 'agent',
        text: '<swarm_silent_exit_nudge group="grp-live" worker="author" taskSeq="2">\nYou finished...\n</swarm_silent_exit_nudge>',
      },
    )
    const spy = h.makeSpyCtx({ conversationId: 51, locale: 'zh-CN' })
    await h.withMount(
      spy,
      e(h.components.SwarmSilentExitNudgeCard, { conversationId: 51, entry: nudgeEntry }),
      async ({ host }) => {
        const toggle = host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-disclosure')!
        assert.equal(toggle.getAttribute('aria-expanded'), 'false')
        assert.match(host.textContent ?? '', /看板回帖提醒/)
        assert.match(host.textContent ?? '', /@author/)
        assert.match(host.textContent ?? '', /#2/)
        assert.doesNotMatch(host.textContent ?? '', /<swarm_silent_exit_nudge/)

        await actClick(toggle)
        assert.equal(toggle.getAttribute('aria-expanded'), 'true')
        assert.match(host.querySelector('.sw-receipt-expanded')?.textContent ?? '', /swarm_board_post/)
        assert.doesNotMatch(host.textContent ?? '', /<swarm_silent_exit_nudge/)

        await actClick(host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!)
        assert.deepEqual(spy.workbenchCalls, ['groups'])
        assert.deepEqual(spy.workbenchParamCalls, [{ groupId: 'grp-live', postSeq: 2 }])
      },
    )
  })
})
