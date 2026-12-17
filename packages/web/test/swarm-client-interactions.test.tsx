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
import { actClick, ensureHappyDom, mustQuery } from './helpers/dom-harness.js'
import {
  DEFAULT_SWARM_CONVERSATIONS, T0, actionPairs, boardViewFixture, clickSel, convSummary, coordConv,
  coordinatorIndexFixture, createSwarmDomHarness, expectMatches, makeBoardGroup, makeBoardMember, makeBoardPost,
  makeReceiptEntry, toolViewProps, workerConv, type SwarmDomHarness, type SwarmMountHandle, type SwarmMountOptions,
} from './helpers/swarm-client-harness.js'

ensureHappyDom()

const e = React.createElement
let h: SwarmDomHarness
const lightOf = (host: HTMLElement) => host.querySelector('.helmx-status-light')
const expectLight = (host: HTMLElement, tone: string, label: string, msg?: string) => {
  assert.equal(lightOf(host)?.getAttribute('data-tone'), tone, msg)
  assert.equal(lightOf(host)?.querySelector('.helmx-sr-only')?.textContent ?? '', label, msg)
}
const ariaLabelParts = (el: HTMLElement) => (el.getAttribute('aria-labelledby') ?? '').split(' ').map((id) => document.getElementById(id)?.textContent ?? '')
// 单笔失败只保留左侧 --err 红叉：图标换 x 并带 Tooltip、读屏文案经 aria-labelledby 进入可访问名称，且不再出失败状态灯与失败徽标
const expectFailedMark = (host: HTMLElement, label: string, msg?: string) => {
  const row = mustQuery<HTMLElement>(host, '.helmx-timeline-row[data-error]')
  const icon = mustQuery<HTMLElement>(row, '.helmx-timeline-row-icon')
  assert.ok(icon.querySelector('.lucide-x') !== null && icon.getAttribute('title') === label && icon.getAttribute('aria-hidden') === 'true', msg)
  assert.equal(mustQuery<HTMLElement>(row, '.helmx-sr-only').textContent, label, msg)
  assert.ok(lightOf(host) === null && host.querySelector('.badge-err') === null && host.querySelector('.lucide-bot, .lucide-network') === null, `${msg ?? ''}: no failed light/badge or tinted business icon`)
}
const toggleExpand = async (host: HTMLElement): Promise<HTMLButtonElement> => {
  const toggle = host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-disclosure')!
  assert.equal(toggle.getAttribute('aria-expanded'), 'false')
  await actClick(toggle)
  assert.equal(toggle.getAttribute('aria-expanded'), 'true')
  return toggle
}
const mountTool = (props: Partial<ToolViewProps>, fn: (m: SwarmMountHandle) => Promise<void> | void, opts?: SwarmMountOptions) =>
  h.withMount(e(h.components.SwarmToolView, toolViewProps(props)), fn, opts)
const mountTray = (fn: (m: SwarmMountHandle) => Promise<void> | void, opts?: SwarmMountOptions & { conversation?: ReturnType<typeof coordConv> }) =>
  h.withMount(e(h.components.SwarmActiveTray, { conversation: opts?.conversation ?? coordConv() }), fn, opts)
const mountReport = (
  entry: ReturnType<typeof makeReceiptEntry>,
  fn: (m: SwarmMountHandle) => Promise<void> | void,
  opts?: SwarmMountOptions & { entries?: ReturnType<typeof makeReceiptEntry>[] },
) => h.withMount(e(h.components.SwarmBoardReportCard, { conversationId: 50, entry, ...(opts?.entries ? { entries: opts.entries } : {}) }), fn, opts)

describe('swarm-client-interactions', () => {
  beforeAll(async () => { h = await createSwarmDomHarness() })
  afterEach(() => { h?.resetDefaultStubs() })
  afterAll(() => { h?.dispose() })

  test('client 入口模块导出契约：除 __helmxClientCss 外全部为 PascalCase 组件函数', () => {
    for (const [name, value] of Object.entries(h.rawModule)) {
      if (name === '__helmxClientCss') continue
      assert.match(name, /^[A-Z]/, `client 入口导出必须为 PascalCase 组件：${name}`)
      assert.equal(typeof value, 'function', `导出 ${name} 必须为组件函数`)
    }
  })

  test('SwarmToolView：dispatch 完成态点击打开成员会话抽屉，黑板发布行打开工作台面板，有目标行右侧 external-link，无目标行不可点', async () => {
    const spy = h.makeSpyCtx()
    await mountTool({
      toolName: 'swarm_dispatch_worker', durationMs: 4200,
      input: { name: 'author', prompt: 'Implement token refresh in isolated worktree and post handoff when done' },
      result: 'Dispatched @author (#51) in group grp-live, brief=#1.',
      presentationMeta: { workerConversationId: 51, groupId: 'grp-live', memberName: 'author', seq: 1 },
    }, async ({ host }) => {
      expectMatches(host.textContent ?? '', [/Dispatch member/, /@author/, /#1/, /Implement token refresh/])
      const btn = host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
      assert.ok(btn !== null && !btn.closest('.helmx-timeline-row')!.hasAttribute('data-error') && !btn.closest('.helmx-timeline-row')!.hasAttribute('data-stacked'))
      assert.ok(host.querySelector('.helmx-timeline-row-link')?.classList.contains('lucide-external-link') === true)
      assert.deepEqual(ariaLabelParts(btn), ['Dispatch member', '@author · Implement token refresh in isolated worktree and post handoff when done', '#1', 'Done', '4.2s'])
      await actClick(btn)
      assert.deepEqual([spy.openConversationDrawerCalls, spy.openWorkbenchCalls.length], [[51], 0])
    }, { spy })

    await mountTool({
      toolName: 'swarm_dispatch_worker', durationMs: 1200, input: { name: 'author', prompt: 'Fix layout', model: 'zhipu/glm-5.1', effort: 'high' },
      result: 'Dispatched @author (#51).', presentationMeta: { workerConversationId: 51, groupId: 'grp-live', memberName: 'author', seq: 2, model: 'zhipu/glm-5.1', effort: 'high' },
    }, ({ host }) => {
      const row = host.querySelector('.helmx-timeline-row')!
      assert.deepEqual([row.hasAttribute('data-stacked'), row.querySelector('.helmx-model-badge')?.textContent], [true, 'glm-5.1·high'])
    }, { spy })

    await mountTool({
      callId: 'call-json-only', toolName: 'swarm_dispatch_worker', input: { name: 'author', prompt: 'Implement auth' },
      result: JSON.stringify({ workerConversationId: 99, groupId: 'grp-json', name: 'author', postSeq: 8 }),
    }, async ({ host }) => {
      assert.doesNotMatch(host.textContent ?? '', /#8/)
      const row = host.querySelector<HTMLElement>('.helmx-timeline-row')!
      assert.ok(row !== null && row.querySelector('button, .helmx-timeline-row-link, .helmx-timeline-row-chevron') === null && host.querySelector('details.tool-call-details') === null)
      assert.deepEqual([row.getAttribute('aria-expanded'), row.getAttribute('aria-controls')], [null, null])
      await actClick(row)
      assert.deepEqual(spy.openConversationDrawerCalls, [51])
      assert.ok(host.querySelector('details.tool-call-details') === null)
    }, { spy })

    const summaryCases: Array<[Partial<ToolViewProps>, RegExp]> = [
      [{ callId: 'call-read0', toolName: 'swarm_board_read', presentationMeta: { groupId: 'grp-live', seq: 0, postCount: 0 } }, /0 posts/],
      [{ callId: 'call-abort-noop', toolName: 'swarm_abort_worker', presentationMeta: { workerConversationId: 51, memberName: 'author', aborted: false } }, /not running/],
      [{ callId: 'call-close-retained', toolName: 'swarm_close_group', presentationMeta: { groupId: 'grp-live', retainedCount: 2 } }, /2 branches kept for merge/],
    ]
    for (const [props, expected] of summaryCases) await mountTool(props, ({ host }) => { assert.match(host.textContent ?? '', expected) }, { spy })

    await mountTool({
      callId: 'call-2', toolName: 'swarm_board_post', input: { to: ['verifier'], kind: 'handoff', body: 'Token refresh implemented, ready for review.' },
      result: 'Posted #2 [handoff] -> verifier (wake=true).', presentationMeta: { groupId: 'grp-live', postKind: 'handoff', seq: 2 },
    }, async ({ host }) => {
      expectMatches(host.textContent ?? '', [/Handoff/, /-> @verifier/, /ready for review/, /#2/])
      assert.ok(host.querySelector('.helmx-timeline-row-link.lucide-external-link') !== null)
      await clickSel(host, 'button.helmx-timeline-row-body')
      assert.deepEqual(spy.openWorkbenchCalls, [{ panelId: 'groups', params: { groupId: 'grp-live', postSeq: 2 } }])
    }, { spy })

    await mountTool({ callId: 'call-3', toolName: 'swarm_abort_worker', input: { groupId: 'grp-live', name: 'someone-new' }, status: 'running', startedAt: 1000 }, async ({ host }) => {
      const row = host.querySelector<HTMLElement>('.helmx-timeline-row')!
      assert.ok(row !== null && row.getAttribute('aria-expanded') === null && host.querySelector('.helmx-timeline-row button') === null)
      assert.match(host.textContent ?? '', /Abort member/)
      await actClick(row)
      assert.ok(host.querySelector('details.tool-call-details') === null)
      assert.deepEqual([spy.openConversationDrawerCalls, spy.openWorkbenchCalls.length], [[51], 1])
    }, { spy })
    assert.deepEqual(spy.actionCalls, [])
  })

  test('SwarmToolView：错误态只保留左侧红叉并如实展示错误首行，zh-CN 显示自然中文摘要', async () => {
    await mountTool({
      callId: 'call-e1', toolName: 'swarm_close_group', input: { groupId: 'grp-live' }, status: 'error',
      result: 'swarm_worktree_unmerged: author worktree has 3 unmerged commits\nresolve or keepWorktree',
    }, ({ host }) => {
      const text = host.textContent ?? ''
      expectMatches(text, [/Close swarm group/, /swarm_worktree_unmerged: author worktree has 3 unmerged commits/])
      assert.doesNotMatch(text, /resolve or keepWorktree/)
      expectFailedMark(host, 'Failed')
    })
    await mountTool({
      callId: 'call-e2', toolName: 'swarm_board_post', input: { to: ['coordinator'], kind: 'blocker', body: '集成环境不可用，等待基础设施恢复。' },
    }, ({ host }) => { expectMatches(host.textContent ?? '', [/黑板发布/, /受阻/]) }, { ctx: { locale: 'zh-CN' }, conversations: DEFAULT_SWARM_CONVERSATIONS })
  })

  test('SwarmToolView：status=done+isError=true 与 status=error 同判失败（左侧红叉、错误首行优先、无失败灯/徽标），非字符串 result 不编造诊断，running/done 不回归', async () => {
    const spy = h.makeSpyCtx()
    const trace: ToolTrace = {
      key: 'tool:call-e3', callId: 'call-e3', toolName: 'swarm_dispatch_worker', status: 'done', isError: true, durationMs: 1500,
      input: { name: 'author', prompt: 'Implement token refresh in isolated worktree' },
      resultText: '\n   \nswarm_node_offline: node code2 is offline (409)\nretry after the node reconnects',
      presentationMeta: { groupId: 'grp-live', workerConversationId: 51, memberName: 'author' },
    }
    const doneErrorProps = buildToolViewProps(trace, 50)
    assert.deepEqual([doneErrorProps.status, doneErrorProps.isError], ['done', true])

    await h.withMount(e(h.components.SwarmToolView, doneErrorProps), async ({ host }) => {
      const row = host.querySelector<HTMLElement>('.helmx-timeline-row')!
      assert.ok(row.hasAttribute('data-error') && row.querySelector('[data-error]') === null)
      expectFailedMark(host, 'Failed')
      const summary = host.querySelector('.helmx-timeline-row-summary')!
      const firstLine = 'swarm_node_offline: node code2 is offline (409)'
      assert.deepEqual([summary.textContent, summary.getAttribute('title')], [firstLine, firstLine])
      assert.doesNotMatch(host.textContent ?? '', /Implement token refresh/)
      assert.match(host.textContent ?? '', /1\.5s/)
      const btn = host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
      assert.deepEqual(ariaLabelParts(btn), ['Dispatch member', 'Failed', firstLine, '1.5s'])
      await actClick(btn)
      assert.deepEqual(spy.openConversationDrawerCalls, [51])
    }, { spy })

    const nonStringCases: Array<[string, undefined | Record<string, unknown> | unknown[], 'done' | 'error']> = [
      ['missing', undefined, 'error'], ['object', { code: 'swarm_worktree_unmerged' }, 'done'], ['array', ['swarm_worktree_unmerged'], 'done'],
    ]
    for (const [label, result, status] of nonStringCases) {
      await mountTool({
        callId: `call-e-ns-${label}`, toolName: 'swarm_abort_worker', input: { name: 'author' }, status, isError: true,
        presentationMeta: { workerConversationId: 51, memberName: 'author' }, ...(result !== undefined ? { result } : {}),
      }, ({ host }) => {
        expectFailedMark(host, 'Failed', label)
        assert.equal(host.querySelector('.helmx-timeline-row[data-error] .helmx-timeline-row-summary')?.textContent, '@author')
        assert.doesNotMatch(host.textContent ?? '', /swarm_worktree_unmerged|object|"code"/)
      }, { spy })
    }

    const regressions: Array<[Partial<ToolViewProps>, string, string]> = [
      [{ callId: 'call-ok-done', toolName: 'swarm_board_post', isError: false, durationMs: 4200, input: { to: ['verifier'], kind: 'handoff', body: 'Token refresh implemented.' }, result: 'Posted #2 [handoff] -> verifier (wake=true).', presentationMeta: { groupId: 'grp-live', postKind: 'handoff', seq: 2 } }, 'done', 'Done'],
      [{ callId: 'call-ok-running', toolName: 'swarm_abort_worker', input: { groupId: 'grp-live', name: 'someone-new' }, status: 'running', startedAt: 1000 }, 'working', 'Running'],
    ]
    for (const [props, tone, label] of regressions) {
      await mountTool(props, ({ host }) => {
        expectLight(host, tone, label)
        assert.ok(host.querySelector('.helmx-timeline-row[data-error]') === null && host.textContent?.includes(label) === true)
      }, { spy })
    }
    assert.deepEqual(spy.openConversationDrawerCalls, [51])

    await mountTool({
      callId: 'call-e-zh', toolName: 'swarm_close_group', input: { groupId: 'grp-live' }, status: 'done', isError: true, durationMs: 300,
      result: 'swarm_worktree_unmerged: author worktree has 3 unmerged commits\nresolve or keepWorktree',
    }, ({ host }) => {
      const text = host.textContent ?? ''
      expectMatches(text, [/结单协同编组/, /300ms/])
      expectFailedMark(host, '失败')
      assert.equal(host.querySelector('.helmx-timeline-row[data-error] .helmx-timeline-row-summary')?.textContent, 'swarm_worktree_unmerged: author worktree has 3 unmerged commits')
      assert.doesNotMatch(text, /resolve or keepWorktree/)
      assert.ok(host.querySelector('.helmx-timeline-row[data-error] button.helmx-timeline-row-body') !== null)
    }, { ctx: { locale: 'zh-CN' } })
  })

  test('SwarmToolView/ActiveTray/Panel DOM 抽查：按组过滤 @member、消费 live.tools 与已归档成员回退', async () => {
    h.setStubState({
      docs: {
        index: {
          workers: [
            { conversationId: 901, coordinatorConversationId: 900, profileId: 'coder', groupId: 'grp-other', name: 'author', createdAt: 1 },
            { conversationId: 51, coordinatorConversationId: 50, profileId: 'coder', groupId: 'grp-live', name: 'author', createdAt: 2 },
          ],
          groups: [],
        },
        'board-badges': { byConversation: {} },
      },
    })
    for (const props of [
      { toolName: 'swarm_inspect_worker', input: { groupId: 'grp-live', name: 'author' }, result: 'Member @author (#51)', presentationMeta: { groupId: 'grp-live', workerConversationId: 51, memberName: 'author' } },
      { toolName: 'swarm_inspect_worker', input: { groupId: 'grp-live', name: 'author' }, status: 'running' as const, presentationMeta: { groupId: 'grp-live', memberName: 'author' } },
    ]) {
      await mountTool(props, async ({ host, spy }) => {
        const btn = host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
        assert.ok(btn.closest('.helmx-timeline-row') !== null)
        await actClick(btn)
        assert.deepEqual(spy.openConversationDrawerCalls, [51])
      })
    }

    h.stubBoard(boardViewFixture(), coordinatorIndexFixture(), {
      conversationLives: { 52: { conversationId: 52, text: '', tools: [{ callId: 'c1', toolName: 'bash', input: { command: 'pnpm test:unit' }, status: 'running' }], updatedAt: Date.now() } },
    })
    await mountTray(async ({ host }) => {
      assert.match(host.textContent ?? '', /pnpm test:unit/)
      await clickSel(host, '.sw-tray-bar-toggle')
      const line = host.querySelector('.sw-tray-row-live')!
      assert.equal(line.querySelector('.conv-activity-label')?.textContent, 'bash')
      assert.equal(line.querySelector('.conv-activity-text')?.textContent, 'pnpm test:unit')
    })

    await h.withMount(e(h.components.SwarmWorkbenchPanel, { conversation: coordConv() }), ({ host }) => {
      const live = [...host.querySelectorAll('.sw-panel-member-item .conv-activity-line')]
        .find((line) => line.querySelector('.conv-activity-label')?.textContent === 'bash')
      assert.equal(live?.querySelector('.conv-activity-text')?.textContent, 'pnpm test:unit')
    })

    const evictedBoard = boardViewFixture({ group: makeBoardGroup({ id: 'grp-evicted', status: 'closed' }) })
    h.resetDefaultStubs()
    await h.withMount(
      e(h.components.SwarmWorkbenchPanel, { conversation: workerConv(52, 'verifier archived', ['swarm-worker-archived']) }),
      async ({ host, spy }) => {
        expectMatches(host.textContent ?? '', [/Completed/, /helmx\/author/])
        assert.deepEqual(actionPairs(spy), [{ actionId: 'board_status', input: {} }])
        await clickSel(host, '.sw-panel-history-toggle')
        assert.deepEqual(actionPairs(spy)[1], { actionId: 'board_read', input: { groupId: 'grp-evicted', limit: 200 } })
      },
      { ctx: { conversationId: 52, callAction: async (id) => id === 'board_status' ? evictedBoard : id === 'board_read' ? { groupId: 'grp-evicted', headSeq: 3, posts: evictedBoard['posts'] } : {} } },
    )
  })

  test('SwarmActiveTray：无活跃事项返回 null；working/blocked 成员渲染 HUD 与可展开行，行内零中止按钮防误触', async () => {
    h.stubBoard()
    await mountTray(({ host }) => { assert.equal(host.textContent ?? '', '') })

    h.stubBoard(boardViewFixture())
    await mountTray(async ({ host, spy }) => {
      expectMatches(host.textContent ?? '', [/1 working/, /1\/2 delivered/, /Generating/])
      const toggle = host.querySelector<HTMLButtonElement>('.sw-tray-bar-toggle')!
      assert.equal(toggle.getAttribute('aria-expanded'), 'false')
      await actClick(toggle)
      const row = host.querySelector<HTMLButtonElement>('.sw-tray-row-main')!
      assert.match(host.textContent ?? '', /@verifier/)
      assert.ok(host.querySelector('.dock-tray-row-id, .sw-tray-row-actions .dock-tray-row-abort') === null)
      assert.doesNotMatch(row.textContent ?? '', /#52/)
      await actClick(row)
      assert.deepEqual(spy.openConversationDrawerCalls, [52])
    })

    await mountTray(({ host, subscribedSessionKeys }) => {
      assert.ok((host.textContent ?? '') === '' && host.querySelector('.sw-tray, .sw-tray-workbench') === null)
      assert.deepEqual(subscribedSessionKeys, [])
    }, { conversation: workerConv(), ctx: { conversationId: 51 } })

    const blockedFixture = boardViewFixture()
    ;(blockedFixture['members'] as Array<{ liveState: string }>)[1]!.liveState = 'blocked'
    h.stubBoard(blockedFixture)
    await mountTray(async ({ host, spy }) => {
      assert.match(host.textContent ?? '', /1 blocked/)
      await clickSel(host, '.sw-tray-bar-toggle')
      assert.ok(host.querySelector('.sw-tray-row-actions .dock-tray-row-abort') === null)
      await clickSel(host, '.sw-tray-row-main')
      assert.deepEqual(spy.openConversationDrawerCalls, [52])
    })

    const allIdle = boardViewFixture()
    for (const m of allIdle['members'] as Array<{ liveState: string }>) m.liveState = 'idle'
    for (const fixture of [allIdle, boardViewFixture({ group: makeBoardGroup({ status: 'closed' }) })]) {
      h.stubBoard(fixture)
      await mountTray(({ host }) => { assert.equal(host.textContent ?? '', '') })
    }
  })

  test('SwarmActiveTray：12 名并发成员展开后按 ID 固定顺序全量渲染（不置顶 blocked）、去 #ID、耗时常显、无误触中止按钮且第 12 名成员可跳转', async () => {
    const NOW = T0 + 95_000
    const members = Array.from({ length: 12 }, (_, idx) => {
      const n = String(idx + 1).padStart(2, '0')
      return makeBoardMember(`worker-${n}`, 101 + idx, {
        isolation: 'worktree', cwd: `/repo-wt/worker-${n}`, worktreeId: `local:/repo-wt/worker-${n}`, createdAt: T0 + idx * 1000,
        liveState: idx === 4 ? 'blocked' : 'working', runStartedAt: NOW - (idx + 5) * 1000, ...(idx === 4 ? { pendingAskSince: NOW - 15_000 } : {}), turnCount: 0,
      })
    })
    const conversations = [
      coordConv(),
      ...members.map((m, idx) => convSummary(m['conversationId'] as number, m['name'] as string, {
        tags: ['swarm-worker'], status: idx === 4 ? 'blocked' : 'working', doing: `handling slice ${idx + 1}`,
        runStartedAt: m['runStartedAt'] as number, ...(idx === 4 ? { pendingAskCount: 1, pendingAskSince: NOW - 15_000 } : {}),
      })),
    ]
    h.stubBoard(boardViewFixture({
      group: makeBoardGroup({ title: '12 并发协同组', activeWorkerCount: 12, headSeq: 1, createdAt: T0, updatedAt: NOW }),
      members: [...members].reverse(), posts: [], activeWorkingMembers: members.map((m) => m['name']),
    }))
    await mountTray(async ({ host, spy }) => {
      assert.match(host.querySelector('.sw-tray-frontline')?.textContent ?? '', /Waiting for approval/)
      await clickSel(host, '.sw-tray-bar-toggle')
      const rows = [...host.querySelectorAll<HTMLElement>('.sw-tray-row')]
      assert.deepEqual([rows.length, host.querySelectorAll('.dock-tray-row-id').length], [12, 0])
      for (const [idx, row] of rows.entries()) {
        assert.match(row.textContent ?? '', new RegExp(`@worker-${String(idx + 1).padStart(2, '0')}`))
        const main = row.querySelector<HTMLElement>('.sw-tray-row-main')!
        assert.ok(main !== null && main.querySelector('.sw-tray-row-live') !== null && main.querySelector('.sw-tray-row-elapsed') !== null && row.querySelector('.sw-tray-row-actions .dock-tray-row-abort') === null)
        const children = [...main.children]
        assert.ok(children.findIndex((el) => el.classList.contains('sw-tray-row-elapsed')) > children.findIndex((el) => el.classList.contains('sw-tray-row-live')))
      }
      assert.ok(rows[4]!.querySelector('.sw-tray-row-elapsed-warn') !== null && rows[0]!.querySelector('.sw-tray-row-elapsed-warn') === null)
      assert.match(rows[11]!.textContent ?? '', /@worker-12/)
      await clickSel(rows[11]!, '.sw-tray-row-main')
      assert.deepEqual(spy.openConversationDrawerCalls, [112])
    }, { conversations, serverNowMs: NOW })
  })

  test('SwarmBoardReportCard：26px 单行轨迹与左侧 chevron 原地折叠展开、MarkdownView 渲染、活跃成员页脚与右侧跳转工作台', async () => {
    const enEntry = makeReceiptEntry('e-10', {
      fromSeq: 5, toSeq: 5, postCount: 1, activeWorkingMembers: ['slow'],
      posts: [makeBoardPost(5, {
        from: 'fast', to: ['coordinator'], kind: 'done', refs: [2], body: '**Fast slice** ready with `auth.ts` patch.', createdAt: T0 + 9_000,
        worktreeSnapshot: { worktreeId: 'wt-fast', branch: 'helmx/fast', commitsAhead: 1, dirtyCount: 0, changedFilesPreview: ['src/auth.ts'] },
      })],
    })
    await mountReport(enEntry, async ({ host, spy }) => {
      const headerText = host.textContent ?? ''
      expectMatches(headerText, [/Board message/, /Delivered/, /@fast/, /Fast slice/])
      assert.doesNotMatch(headerText, /Swarm report|协同汇总|Still working/)
      assert.ok(host.querySelector('.sw-receipt-pill, .helmx-timeline-row[data-error], .helmx-timeline-row-actions, .sw-receipt-expanded') === null)

      const toggleBtn = host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-disclosure')!
      const navBtn = host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
      const firstSvg = toggleBtn.querySelector('.helmx-timeline-row-leading')?.firstElementChild
      assert.ok(navBtn.getAttribute('aria-expanded') === null && firstSvg?.classList.contains('helmx-timeline-row-chevron') && firstSvg.classList.contains('lucide-chevron-right'))
      assert.equal(toggleBtn.contains(navBtn) || navBtn.contains(toggleBtn), false)
      const bodyWrap = host.querySelector<HTMLElement>(`#${CSS.escape(toggleBtn.getAttribute('aria-controls')!)}`)!
      assert.ok(bodyWrap.hasAttribute('hidden'))

      await toggleExpand(host)
      assert.ok(toggleBtn.querySelector('.helmx-timeline-row-chevron')?.classList.contains('lucide-chevron-down') && !bodyWrap.hasAttribute('hidden'))

      const expanded = host.querySelector<HTMLElement>('.sw-receipt-expanded')!
      const mdBody = expanded.querySelector<HTMLElement>('.sw-receipt-post-md')!
      assert.deepEqual([mdBody.querySelector('strong')?.textContent, mdBody.querySelector('code')?.textContent], ['Fast slice', 'auth.ts'])
      assert.match(expanded.querySelector('.sw-panel-post-worktree')?.textContent ?? '', /helmx\/fast/)
      assert.match(expanded.querySelector('.sw-receipt-post-refs')?.textContent ?? '', /#2/)
      assert.match(expanded.querySelector('.sw-receipt-active-footer')?.textContent ?? '', /Still working: @slow/)
      assert.doesNotMatch(expanded.textContent ?? '', /No wake|Woke/)
      assert.ok(navBtn.querySelector('.lucide-external-link') !== null)
      await actClick(navBtn)
      assert.deepEqual(spy.openWorkbenchCalls, [{ panelId: 'groups', params: { groupId: 'grp-live', postSeq: 5 } }])
    })

    await mountReport(makeReceiptEntry('e-10-zh', {
      fromSeq: 5, toSeq: 5, postCount: 1, activeWorkingMembers: ['slow'],
      posts: [makeBoardPost(5, { from: 'fast', to: ['coordinator'], kind: 'review', body: '请主控确认接口签名。', createdAt: T0 + 9_000 })],
    }), async ({ host }) => {
      expectMatches(host.textContent ?? '', [/看板消息/, /审阅/])
      assert.doesNotMatch(host.textContent ?? '', /协同汇总/)
      await toggleExpand(host)
      assert.match(host.querySelector('.sw-receipt-active-footer')?.textContent ?? '', /仍在执行：@slow/)
    }, { ctx: { locale: 'zh-CN' } })
  })

  test('SwarmBoardReportCard：blocker/stall 默认折叠并保留错误样式、多条合并截断、idleCatchup 与空回执回退', async () => {
    await mountReport(makeReceiptEntry('e-blk', {
      fromSeq: 4, toSeq: 5, postCount: 2, activeWorkingMembers: [],
      posts: [
        makeBoardPost(4, { to: ['coordinator'], kind: 'blocker', body: 'Integration DB unreachable.', createdAt: 1000 }),
        makeBoardPost(5, { from: 'verifier', to: ['coordinator'], kind: 'comment', wake: false, body: 'Standing by.', createdAt: 1100 }),
      ],
    }), async ({ host }) => {
      assert.ok(host.querySelector('.helmx-timeline-row[data-error]') !== null && host.querySelector('.sw-receipt-expanded') === null)
      assert.match(host.querySelector('.helmx-timeline-row-badges')?.textContent ?? '', /受阻/)
      assert.match(host.querySelector('.helmx-timeline-row-secondary')?.textContent ?? '', /@author/)
      assert.match(host.textContent ?? '', /2 条/)
      await toggleExpand(host)
      assert.match(host.querySelector('.sw-receipt-expanded')?.textContent ?? '', /Integration DB unreachable\./)
    }, { ctx: { locale: 'zh-CN' } })

    await mountReport(makeReceiptEntry('e-stall', {
      fromSeq: 6, toSeq: 6, postCount: 1,
      posts: [makeBoardPost(6, { from: 'system', to: ['coordinator'], kind: 'stall', refs: [5], body: 'All workers idle without wake.', createdAt: 1200 })],
    }), ({ host }) => {
      assert.equal(host.querySelector('button.helmx-timeline-row-disclosure')?.getAttribute('aria-expanded'), 'false')
      assert.ok(host.querySelector('.sw-receipt-expanded, .helmx-timeline-row[data-error]') === null)
    })

    await mountReport(makeReceiptEntry('e-trunc', {
      fromSeq: 1, toSeq: 22, postCount: 22, truncatedPostsCount: 2, idleCatchup: true,
      posts: [makeBoardPost(22, { from: 'slow', to: ['coordinator'], kind: 'done', wake: false, body: 'Long truncated content…', bodyTruncated: true, createdAt: T0 + 19_000 })],
    }), async ({ host }) => {
      expectMatches(host.textContent ?? '', [/全员空闲/, /22 条/])
      await toggleExpand(host)
      expectMatches(host.querySelector('.sw-receipt-expanded')?.textContent ?? '', [/已省略更早的 2 条消息，可打开工作台查看完整记录/, /正文已截断，可打开工作台查看全文/, /未唤醒/])
    }, { ctx: { locale: 'zh-CN' } })

    await mountReport(makeReceiptEntry('e-empty', { fromSeq: 8, toSeq: 8, postCount: 1 }), async ({ host }) => {
      await toggleExpand(host)
      assert.match(host.querySelector('.sw-receipt-expanded')?.textContent ?? '', /No board post details recorded\./)
    })
  })

  test('SwarmBoardWakeupCard：成员唤醒折叠轨迹卡原地展开交接正文并支持跳转工作台', async () => {
    const entry = makeReceiptEntry('e-w1', {
      renderer: 'swarm:board-wakeup', workerName: 'verifier', fromSeq: 2, toSeq: 3, postCount: 2,
      posts: [
        makeBoardPost(2, { refs: [1], body: 'Ready for verification on **auth refresh**.', createdAt: T0 + 28_000, worktreeSnapshot: { worktreeId: 'wt-author', branch: 'helmx/author', commitsAhead: 2, dirtyCount: 0, changedFilesPreview: ['src/auth.ts'] } }),
        makeBoardPost(3, { kind: 'comment', refs: [2], body: 'Please also check edge timeout.', createdAt: T0 + 29_000 }),
      ],
    })
    await h.withMount(e(h.components.SwarmBoardWakeupCard, { conversationId: 52, entry }), async ({ host, spy }) => {
      expectMatches(host.textContent ?? '', [/Swarm wakeup/, /@author -> @verifier/, /2 posts/])
      assert.ok(host.querySelector('.sw-receipt-pill') === null)
      await toggleExpand(host)
      const postEls = host.querySelectorAll('.sw-receipt-expanded .sw-receipt-post')
      assert.equal(postEls.length, 2)
      assert.match(postEls[0]!.querySelector('.sw-receipt-post-md')?.textContent ?? '', /Ready for verification on auth refresh\./)
      assert.doesNotMatch(postEls[0]!.querySelector('.sw-receipt-post-head')?.textContent ?? '', /Woke|No wake/)
      assert.match(postEls[0]!.querySelector('.sw-panel-post-worktree')?.textContent ?? '', /helmx\/author/)
      assert.match(postEls[1]!.querySelector('.sw-receipt-post-head')?.textContent ?? '', /Woke/)
      await clickSel(host, 'button.helmx-timeline-row-body')
      assert.deepEqual(spy.openWorkbenchCalls, [{ panelId: 'groups', params: { groupId: 'grp-live', postSeq: 3 } }])
    }, { ctx: { conversationId: 52 } })
  })

  test('SwarmBoardReportCard：多条目合并后默认折叠展示多成员徽章/类型计数/seq范围，展开可直达成员抽屉，含 blocker 同样默认折叠并保留错误样式', async () => {
    h.setStubState({ docs: { index: coordinatorIndexFixture() } })
    const entry1 = makeReceiptEntry('e-rep-1', {
      fromSeq: 1, toSeq: 2, postCount: 2,
      posts: [
        makeBoardPost(1, { to: ['coordinator'], kind: 'done', body: 'Implementation done.', createdAt: T0 + 1_000 }),
        makeBoardPost(2, { from: 'verifier', to: ['coordinator'], kind: 'review', wake: false, refs: [1], body: 'Looks clean.', createdAt: T0 + 2_000 }),
      ],
    })
    const entry2 = makeReceiptEntry('e-rep-2', {
      fromSeq: 3, toSeq: 3, postCount: 1,
      posts: [makeBoardPost(3, { to: ['coordinator'], kind: 'done', refs: [2], body: 'Followup complete.', createdAt: T0 + 3_000 })],
    })
    await mountReport(entry1, async ({ host, spy }) => {
      assert.deepEqual([...host.querySelectorAll('.helmx-timeline-row-secondary .badge')].map((el) => el.textContent ?? ''), ['@author', '@verifier'])
      assert.match(host.querySelector('.helmx-timeline-row-badges')?.textContent ?? '', /Delivered ×2/)
      assert.match(host.querySelector('.helmx-timeline-row-trailing')?.textContent ?? '', /#1–#3/)
      assert.match(host.textContent ?? '', /3 posts/)
      await toggleExpand(host)
      const memberBtns = [...host.querySelectorAll<HTMLButtonElement>('.sw-receipt-member-btn')]
      assert.equal(memberBtns.length, 3)
      await actClick(memberBtns[1]!)
      assert.deepEqual(spy.openConversationDrawerCalls, [52])
    }, { entries: [entry1, entry2] })

    const blockerEntry = makeReceiptEntry('e-rep-block', {
      fromSeq: 4, toSeq: 4, postCount: 1,
      posts: [makeBoardPost(4, { from: 'verifier', to: ['coordinator'], kind: 'blocker', refs: [3], body: 'Tests failed.', createdAt: T0 + 4_000 })],
    })
    await mountReport(entry1, ({ host }) => {
      assert.equal(host.querySelector('button.helmx-timeline-row-disclosure')?.getAttribute('aria-expanded'), 'false')
      assert.ok(host.querySelector('.sw-receipt-expanded') === null && host.querySelector('.helmx-timeline-row[data-error]') !== null)
      assert.equal(host.querySelector('.helmx-timeline-row-badges .badge')?.textContent, '受阻')
    }, { entries: [entry1, blockerEntry], ctx: { locale: 'zh-CN' } })
  })

  test('SwarmSilentExitNudgeCard：默认收起显示看板回帖提醒，展开显示清晰说明（不裸露 XML 标签）并可跳工作台', async () => {
    const nudgeEntry = makeReceiptEntry(
      'e-nudge-1',
      { renderer: 'swarm:silent-exit-nudge', workerName: 'author', taskSeq: 2 },
      { id: 'swarm-nudge:grp-live:author:2', origin: 'agent', text: '<swarm_silent_exit_nudge group="grp-live" worker="author" taskSeq="2">\nYou finished...\n</swarm_silent_exit_nudge>' },
    )
    await h.withMount(e(h.components.SwarmSilentExitNudgeCard, { conversationId: 51, entry: nudgeEntry }), async ({ host, spy }) => {
      expectMatches(host.textContent ?? '', [/看板回帖提醒/, /@author/, /#2/])
      assert.doesNotMatch(host.textContent ?? '', /<swarm_silent_exit_nudge/)
      await toggleExpand(host)
      assert.match(host.querySelector('.sw-receipt-expanded')?.textContent ?? '', /swarm_board_post/)
      assert.doesNotMatch(host.textContent ?? '', /<swarm_silent_exit_nudge/)
      await clickSel(host, 'button.helmx-timeline-row-body')
      assert.deepEqual(spy.openWorkbenchCalls, [{ panelId: 'groups', params: { groupId: 'grp-live', postSeq: 2 } }])
    }, { ctx: { conversationId: 51, locale: 'zh-CN' } })
  })
})
