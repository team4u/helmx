/**
 * builtin:swarm 插件 client 组件 DOM 测试（SwarmToolDetail / SwarmActiveTray / SwarmBoardReportCard / SwarmBoardWakeupCard）：
 * - 纯模型与 UI 注册测试已拆至 swarm-client-model.test.ts；
 * - SwarmWorkbenchPanel / PeekPopover / 时间观测 DOM 测试已拆至 swarm-client-panel-interactions.test.tsx。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import * as React from 'react'
import { actClick, ensureHappyDom, mustQuery } from './helpers/dom-harness.js'
import {
  T0, actionPairs, boardReadFixture, boardStatusFixture, boardViewFixture, clickSel, convSummary, coordConv,
  coordinatorIndexFixture, createSwarmDomHarness, expectMatches, makeBoardGroup, makeBoardMember, makeBoardPost,
  makeReceiptEntry, toolDetailProps, workerConv, type SwarmMountHandle, type SwarmMountOptions,
} from './helpers/swarm-client-harness.js'

ensureHappyDom()

const e = React.createElement
const h = await createSwarmDomHarness()
const receiptDialog = () => document.querySelector<HTMLElement>('.helmx-timeline-detail[role="dialog"]')
const openReceipt = async (host: HTMLElement) => {
  const trigger = mustQuery<HTMLButtonElement>(host, 'button.helmx-timeline-row-body[aria-haspopup="dialog"]')
  assert.equal(host.querySelectorAll('button').length, 1)
  assert.ok(!trigger.querySelector('.helmx-timeline-row-chevron, .helmx-timeline-row-secondary, .badge, .helmx-status-light'))
  await actClick(trigger)
  assert.ok(receiptDialog() && !host.querySelector('.sw-receipt-expanded'))
}
const openBoardFromReceipt = async () => {
  const board = [...receiptDialog()!.querySelectorAll('button')].find(button => ['Open board', '打开黑板'].includes(button.textContent ?? ''))
  assert.ok(board)
  await actClick(board)
  assert.ok(!receiptDialog())
}
const mountTray = (fn: (m: SwarmMountHandle) => Promise<void> | void, opts?: SwarmMountOptions & { conversation?: ReturnType<typeof coordConv> }) =>
  h.withMount(e(h.components.SwarmActiveTray, { conversation: opts?.conversation ?? coordConv() }), fn, opts)
const mountReport = (
  entry: ReturnType<typeof makeReceiptEntry>,
  fn: (m: SwarmMountHandle) => Promise<void> | void,
  opts?: SwarmMountOptions & { entries?: ReturnType<typeof makeReceiptEntry>[] },
) => h.withMount(e(h.components.SwarmBoardReportCard, { conversationId: 50, entry, ...(opts?.entries ? { entries: opts.entries } : {}) }), fn, opts)

describe('swarm-client-interactions', () => {
  test('client 入口模块导出契约：除 __helmxClientCss 外全部为 PascalCase 组件函数', () => {
    for (const [name, value] of Object.entries(h.rawModule)) {
      if (name === '__helmxClientCss') continue
      assert.match(name, /^[A-Z]/, `client 入口导出必须为 PascalCase 组件：${name}`)
      assert.equal(typeof value, 'function', `导出 ${name} 必须为组件函数`)
    }
  })

  test('SwarmToolDetail：从派工详情打开成员会话和黑板，不从原始输出推断目标', async () => {
    const spy = h.makeSpyCtx()
    const { SwarmToolDetail } = h.components
    let closes = 0
    const args = { name: 'author', prompt: 'Implement token refresh', model: 'zhipu/glm-5.1', effort: 'high' }
    const props = { ...toolDetailProps({ toolName: 'swarm_dispatch_worker', input: args }), onClose: () => { closes++ } }
    const presentationMeta = { workerConversationId: 51, groupId: 'grp-live', memberName: 'author', seq: 1, wake: false }
    await h.withMount(e(SwarmToolDetail, { ...props, presentationMeta }), async ({ host, previews }) => {
      expectMatches(host.textContent ?? '', [/@author/, /#51/, /#1/, /Implement token refresh/, /glm-5.1/, /high/, /Standby/])
      await actClick([...host.querySelectorAll('button')].find(btn => btn.textContent === 'Preview member conversation')!)
      assert.deepEqual([previews, spy.openConversationInSplitCalls], [[[51]], []])
    }, { spy })
    await h.withMount(e(SwarmToolDetail, { ...props, toolName: 'run_action', input: { actionId: 'builtin:swarm.dispatch_worker', input: args }, presentationMeta }), async ({ host }) => {
      await clickSel(host, 'button[aria-label="Open message #1 on the board"]')
      assert.deepEqual(spy.openWorkbenchCalls.pop(), { panelId: 'groups', params: { groupId: 'grp-live', postSeq: '1' } })
      assert.equal(closes, 2)
    }, { spy })
    await h.withMount(e(SwarmToolDetail, { ...props, result: JSON.stringify({ workerConversationId: 99, postSeq: 8 }) }), ({ host }) => {
      assert.doesNotMatch(host.textContent ?? '', /#8|#99/)
      assert.doesNotMatch(host.textContent ?? '', /Preview member conversation|Open board/)
    }, { spy })
    assert.deepEqual(spy.actionCalls, [])
  })

  test('黑板详情在直接工具、动作和 MCP 中均保留受众、原文和精确跳转', async () => {
    const args = { to: ['verifier'], kind: 'handoff', body: 'Token refresh implemented, ready for review.' }
    for (const toolName of ['swarm_board_post', 'mcp__helmx__swarm_board_post', 'run_action', 'helmx_action', 'mcp__helmx__helmx_action']) {
      const input = toolName.endsWith('swarm_board_post') ? args : { actionId: 'builtin:swarm.board_post', input: args }
      const presentationMeta = { groupId: 'grp-live', postKind: 'handoff', seq: 2 }
      let closed = false
      const props = toolDetailProps({ toolName, input, presentationMeta, onClose: () => { closed = true } })
      await h.withMount(e(h.components.SwarmToolDetail, props), async ({ host, spy }) => {
        expectMatches(host.textContent ?? '', [/Handoff/, /@verifier/, /ready for review/, /#2/])
        await actClick([...host.querySelectorAll('button')].find(btn => btn.textContent === 'Open board')!)
        assert.ok(closed)
        assert.deepEqual(spy.openWorkbenchCalls, [{ panelId: 'groups', params: { groupId: 'grp-live', postSeq: '2' } }])
      })
    }
  })

  test('SwarmToolDetail/ActiveTray/Panel DOM 抽查：按组过滤 @member、消费 live.tools 与已归档成员回退', async () => {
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
      await h.withMount(e(h.components.SwarmToolDetail, toolDetailProps(props)), async ({ host, spy, previews }) => {
        await actClick([...host.querySelectorAll('button')].find(btn => btn.textContent === 'Preview member conversation')!)
        assert.deepEqual([previews, spy.openConversationInSplitCalls], [[[51]], []])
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

    const evictedBoard = boardViewFixture({
      group: makeBoardGroup({ id: 'grp-evicted', status: 'closed', headSeq: 2 }),
      posts: (boardViewFixture()['posts'] as object[]).map(post => ({ ...post, groupId: 'grp-evicted' })),
    })
    h.resetDefaultStubs()
    await h.withMount(
      e(h.components.SwarmWorkbenchPanel, { conversation: workerConv(52, 'verifier archived', ['swarm-worker-archived']) }),
      async ({ host, spy }) => {
        expectMatches(host.textContent ?? '', [/Completed/, /helmx\/author/])
        assert.deepEqual(actionPairs(spy), [
          { actionId: 'board_status', input: {} }, { actionId: 'board_read', input: { groupId: 'grp-evicted', limit: 20 } },
        ])
        await clickSel(host, '.sw-panel-history-toggle')
        assert.equal(spy.actionCalls.length, 2)
      },
      { ctx: { conversationId: 52, callAction: async (id) => id === 'board_status' ? boardStatusFixture(evictedBoard) : id === 'board_read' ? boardReadFixture(evictedBoard) : {} } },
    )
  })

  test('SwarmActiveTray：无活跃事项返回 null；working/blocked 成员渲染 HUD 与可展开行，行内零中止按钮防误触', async () => {
    h.stubBoard()
    await mountTray(({ host }) => { assert.equal(host.textContent ?? '', '') })

    h.stubBoard(boardViewFixture())
    await mountTray(async ({ host, spy, previews }) => {
      expectMatches(host.textContent ?? '', [/1 working/, /1\/2 delivered/, /Generating/])
      const toggle = host.querySelector<HTMLButtonElement>('.sw-tray-bar-toggle')!
      assert.equal(toggle.getAttribute('aria-expanded'), 'false')
      await actClick(toggle)
      const row = host.querySelector<HTMLButtonElement>('.sw-tray-row-main')!
      assert.match(host.textContent ?? '', /@verifier/)
      assert.ok(host.querySelector('.dock-tray-row-id, .sw-tray-row-actions .dock-tray-row-abort') === null)
      assert.doesNotMatch(row.textContent ?? '', /#52/)
      await actClick(row)
      assert.deepEqual(spy.openConversationInSplitCalls, [])
      assert.deepEqual(previews, [[52]])
    })

    await mountTray(({ host, subscribedSessionKeys }) => {
      assert.ok((host.textContent ?? '') === '' && host.querySelector('.sw-tray, .sw-tray-workbench') === null)
      assert.deepEqual(subscribedSessionKeys, [])
    }, { conversation: workerConv(), ctx: { conversationId: 51 } })

    const blockedFixture = boardViewFixture()
    ;(blockedFixture['members'] as Array<{ liveState: string }>)[1]!.liveState = 'blocked'
    h.stubBoard(blockedFixture)
    await mountTray(async ({ host, spy, previews }) => {
      assert.match(host.textContent ?? '', /1 blocked/)
      await clickSel(host, '.sw-tray-bar-toggle')
      assert.ok(host.querySelector('.sw-tray-row-actions .dock-tray-row-abort') === null)
      await clickSel(host, '.sw-tray-row-main')
      assert.deepEqual(spy.openConversationInSplitCalls, [])
      assert.deepEqual(previews, [[52]])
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
      ...members.map((m, idx) => convSummary(m.conversationId, m.name, {
        tags: ['swarm-worker'], status: idx === 4 ? 'blocked' : 'working', doing: `handling slice ${idx + 1}`,
        runStartedAt: m.runStartedAt, ...(idx === 4 ? { pendingAskCount: 1, pendingAskSince: NOW - 15_000 } : {}),
      })),
    ]
    h.stubBoard(boardViewFixture({
      group: makeBoardGroup({ title: '12 并发协同组', activeWorkerCount: 12, headSeq: 1, createdAt: T0, updatedAt: NOW }),
      members: [...members].reverse(), posts: [], activeWorkingMembers: members.map((m) => m['name']),
    }))
    await mountTray(async ({ host, spy, previews }) => {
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
      assert.deepEqual(spy.openConversationInSplitCalls, [])
      assert.deepEqual(previews, [[112]])
    }, { conversations, serverNowMs: NOW })
  })

  test('SwarmBoardReportCard：整行打开独立详情、MarkdownView 渲染、活跃成员页脚与详情跳转工作台', async () => {
    const enEntry = makeReceiptEntry(10, {
      fromSeq: 5, toSeq: 5, postCount: 1, activeWorkingMembers: ['slow'],
      posts: [makeBoardPost(5, {
        from: 'fast', to: ['coordinator'], kind: 'done', refs: [2], body: '**Fast slice** ready with `auth.ts` patch.', createdAt: T0 + 9_000,
        worktreeSnapshot: { worktreeId: 'wt-fast', branch: 'helmx/fast', commitsAhead: 1, dirtyCount: 0, changedFilesPreview: ['src/auth.ts'] },
      })],
    })
    await mountReport(enEntry, async ({ host, spy }) => {
      const headerText = host.textContent ?? ''
      expectMatches(headerText, [/Board message/, /Delivered/, /@fast/, /#5/])
      assert.doesNotMatch(headerText, /Fast slice|auth.ts|Still working/)
      assert.ok(host.querySelector('.sw-receipt-pill, .helmx-timeline-row[data-error], .helmx-timeline-row-actions, .sw-receipt-expanded') === null)

      await openReceipt(host)
      const expanded = mustQuery<HTMLElement>(receiptDialog()!, '.sw-receipt-expanded')
      const mdBody = expanded.querySelector<HTMLElement>('.sw-receipt-post-md')!
      assert.deepEqual([mdBody.querySelector('strong')?.textContent, mdBody.querySelector('code')?.textContent], ['Fast slice', 'auth.ts'])
      assert.match(expanded.querySelector('.sw-panel-post-worktree')?.textContent ?? '', /helmx\/fast/)
      assert.match(expanded.querySelector('.sw-receipt-post-refs')?.textContent ?? '', /#2/)
      assert.match(expanded.querySelector('.sw-receipt-active-footer')?.textContent ?? '', /Still working: @slow/)
      assert.doesNotMatch(expanded.textContent ?? '', /No wake|Woke/)
      assert.ok(expanded.querySelector('button:has(.lucide-copy)'))
      await openBoardFromReceipt()
      assert.deepEqual(spy.openWorkbenchCalls, [{ panelId: 'groups', params: { groupId: 'grp-live', postSeq: '5' } }])
    })

    await mountReport(makeReceiptEntry(100, {
      fromSeq: 5, toSeq: 5, postCount: 1, activeWorkingMembers: ['slow'],
      posts: [makeBoardPost(5, { from: 'fast', to: ['coordinator'], kind: 'review', body: '请主控确认接口签名。', createdAt: T0 + 9_000 })],
    }), async ({ host }) => {
      expectMatches(host.textContent ?? '', [/看板消息/, /审阅/])
      assert.doesNotMatch(host.textContent ?? '', /协同汇总/)
      await openReceipt(host)
      assert.match(receiptDialog()?.querySelector('.sw-receipt-active-footer')?.textContent ?? '', /仍在执行：@slow/)
    }, { ctx: { locale: 'zh-CN' } })
  })

  test('SwarmBoardReportCard：blocker/stall 单行保留信号、多条合并截断、idleCatchup 与空回执回退', async () => {
    await mountReport(makeReceiptEntry(101, {
      fromSeq: 4, toSeq: 5, postCount: 2, activeWorkingMembers: [],
      posts: [
        makeBoardPost(4, { to: ['coordinator'], kind: 'blocker', body: 'Integration DB unreachable.', createdAt: 1000 }),
        makeBoardPost(5, { from: 'verifier', to: ['coordinator'], kind: 'comment', wake: false, body: 'Standing by.', createdAt: 1100 }),
      ],
    }), async ({ host }) => {
      assert.ok(host.querySelector('.helmx-timeline-row[data-error]') === null && receiptDialog() === null)
      assert.match(host.querySelector('.helmx-timeline-row-summary')?.textContent ?? '', /^受阻.*@author/)
      assert.doesNotMatch(host.textContent ?? '', /Integration DB|Standing by/)
      assert.match(host.textContent ?? '', /2 条/)
      await openReceipt(host)
      assert.match(receiptDialog()?.querySelector('.sw-receipt-expanded')?.textContent ?? '', /Integration DB unreachable\./)
    }, { ctx: { locale: 'zh-CN' } })

    await mountReport(makeReceiptEntry(102, {
      fromSeq: 6, toSeq: 6, postCount: 1,
      posts: [makeBoardPost(6, { from: 'system', to: ['coordinator'], kind: 'stall', refs: [5], body: 'All workers idle without wake.', createdAt: 1200 })],
    }), ({ host }) => {
      assert.equal(host.querySelector('button.helmx-timeline-row-body')?.getAttribute('aria-haspopup'), 'dialog')
      assert.ok(!receiptDialog() && !host.querySelector('.helmx-timeline-row[data-error]'))
      assert.match(host.textContent ?? '', /Stalled.*system/)
      assert.doesNotMatch(host.textContent ?? '', /All workers idle without wake/)
    })

    await mountReport(makeReceiptEntry(103, {
      fromSeq: 1, toSeq: 22, postCount: 22, truncatedPostsCount: 2, idleCatchup: true,
      posts: [makeBoardPost(22, { from: 'slow', to: ['coordinator'], kind: 'done', wake: false, body: 'Long truncated content…', bodyTruncated: true, createdAt: T0 + 19_000 })],
    }), async ({ host }) => {
      expectMatches(host.textContent ?? '', [/全员空闲/, /22 条/])
      await openReceipt(host)
      expectMatches(receiptDialog()?.querySelector('.sw-receipt-expanded')?.textContent ?? '', [/已省略更早的 2 条消息，可打开工作台查看完整记录/, /正文已截断，可打开工作台查看全文/, /未唤醒/])
    }, { ctx: { locale: 'zh-CN' } })

    await mountReport(makeReceiptEntry(104, { fromSeq: 8, toSeq: 8, postCount: 1 }), async ({ host }) => {
      await openReceipt(host)
      assert.match(receiptDialog()?.querySelector('.sw-receipt-expanded')?.textContent ?? '', /No board post details recorded\./)
    })
  })

  test('SwarmBoardWakeupCard：成员唤醒详情显示交接正文并支持跳转工作台', async () => {
    const entry = makeReceiptEntry(105, {
      renderer: 'swarm:board-wakeup', workerName: 'verifier', fromSeq: 2, toSeq: 3, postCount: 2,
      posts: [
        makeBoardPost(2, { refs: [1], body: 'Ready for verification on **auth refresh**.', createdAt: T0 + 28_000, worktreeSnapshot: { worktreeId: 'wt-author', branch: 'helmx/author', commitsAhead: 2, dirtyCount: 0, changedFilesPreview: ['src/auth.ts'] } }),
        makeBoardPost(3, { kind: 'comment', refs: [2], body: 'Please also check edge timeout.', createdAt: T0 + 29_000 }),
      ],
    })
    await h.withMount(e(h.components.SwarmBoardWakeupCard, { conversationId: 52, entry }), async ({ host, spy }) => {
      expectMatches(host.textContent ?? '', [/Swarm wakeup/, /Handoff/, /@author → @verifier/, /#2–#3/, /2 posts/])
      assert.doesNotMatch(host.textContent ?? '', /Ready for verification|edge timeout/)
      await openReceipt(host)
      const postEls = receiptDialog()!.querySelectorAll('.sw-receipt-expanded .sw-receipt-post')
      assert.equal(postEls.length, 2)
      assert.match(postEls[0]!.querySelector('.sw-receipt-post-md')?.textContent ?? '', /Ready for verification on auth refresh\./)
      assert.doesNotMatch(postEls[0]!.querySelector('.sw-receipt-post-head')?.textContent ?? '', /Woke|No wake/)
      assert.match(postEls[0]!.querySelector('.sw-panel-post-worktree')?.textContent ?? '', /helmx\/author/)
      assert.match(postEls[1]!.querySelector('.sw-receipt-post-head')?.textContent ?? '', /Woke/)
      await openBoardFromReceipt()
      assert.deepEqual(spy.openWorkbenchCalls, [{ panelId: 'groups', params: { groupId: 'grp-live', postSeq: '3' } }])
    }, { ctx: { conversationId: 52 } })
  })

  test('SwarmBoardReportCard：多条目合并后默认折叠展示多成员/类型计数/seq范围，展开可直达成员抽屉，含 blocker 时保留受阻类型', async () => {
    h.setStubState({ docs: { index: coordinatorIndexFixture() } })
    const entry1 = makeReceiptEntry(106, {
      fromSeq: 1, toSeq: 2, postCount: 2,
      posts: [
        makeBoardPost(1, { to: ['coordinator'], kind: 'done', body: 'Implementation done.', createdAt: T0 + 1_000 }),
        makeBoardPost(2, { from: 'verifier', to: ['coordinator'], kind: 'review', wake: false, refs: [1], body: 'Looks clean.', createdAt: T0 + 2_000 }),
      ],
    })
    const entry2 = makeReceiptEntry(107, {
      fromSeq: 3, toSeq: 3, postCount: 1,
      posts: [makeBoardPost(3, { to: ['coordinator'], kind: 'done', refs: [2], body: 'Followup complete.', createdAt: T0 + 3_000 })],
    })
    await mountReport(entry1, async ({ host, spy, previews }) => {
      assert.match(host.querySelector('.helmx-timeline-row-summary')?.textContent ?? '', /Delivered ×2, Review · @author, @verifier/)
      assert.doesNotMatch(host.textContent ?? '', /Implementation done|Looks clean|Followup complete/)
      assert.match(host.querySelector('.helmx-timeline-row-trailing')?.textContent ?? '', /#1–#3/)
      assert.match(host.textContent ?? '', /3 posts/)
      await openReceipt(host)
      const memberBtns = [...receiptDialog()!.querySelectorAll<HTMLButtonElement>('.sw-receipt-member-btn')]
      assert.equal(memberBtns.length, 3)
      await actClick(memberBtns[1]!)
      assert.deepEqual(spy.openConversationInSplitCalls, [])
      assert.deepEqual(previews, [[52]])
    }, { entries: [entry1, entry2] })

    const blockerEntry = makeReceiptEntry(108, {
      fromSeq: 4, toSeq: 4, postCount: 1,
      posts: [makeBoardPost(4, { from: 'verifier', to: ['coordinator'], kind: 'blocker', refs: [3], body: 'Tests failed.', createdAt: T0 + 4_000 })],
    })
    await mountReport(entry1, ({ host }) => {
      assert.equal(host.querySelector('button.helmx-timeline-row-body')?.getAttribute('aria-haspopup'), 'dialog')
      assert.ok(receiptDialog() === null && host.querySelector('.helmx-timeline-row[data-error]') === null)
      assert.match(host.querySelector('.helmx-timeline-row-summary')?.textContent ?? '', /^受阻/)
      assert.doesNotMatch(host.textContent ?? '', /Tests failed/)
    }, { entries: [entry1, blockerEntry], ctx: { locale: 'zh-CN' } })
  })

  test('SwarmSilentExitNudgeCard：默认收起显示回帖续催，展开显示清晰说明（不裸露 XML 标签）并可跳工作台', async () => {
    const nudgeEntry = makeReceiptEntry(
      501,
      { renderer: 'swarm:silent-exit-nudge', workerName: 'author', taskSeq: 2 },
      { id: 'swarm-nudge:grp-live:author:2', origin: 'agent', text: '<swarm_silent_exit_nudge group="grp-live" worker="author" taskSeq="2">\nYou finished...\n</swarm_silent_exit_nudge>' },
    )
    await h.withMount(e(h.components.SwarmSilentExitNudgeCard, { conversationId: 51, entry: nudgeEntry }), async ({ host, spy }) => {
      expectMatches(host.textContent ?? '', [/回帖续催/, /@author/, /#2/])
      assert.doesNotMatch(host.textContent ?? '', /<swarm_silent_exit_nudge/)
      await openReceipt(host)
      assert.match(receiptDialog()?.querySelector('.sw-receipt-expanded')?.textContent ?? '', /swarm_board_post/)
      assert.doesNotMatch(receiptDialog()?.textContent ?? '', /<swarm_silent_exit_nudge/)
      await openBoardFromReceipt()
      assert.deepEqual(spy.openWorkbenchCalls, [{ panelId: 'groups', params: { groupId: 'grp-live', postSeq: '2' } }])
    }, { ctx: { conversationId: 51, locale: 'zh-CN' } })
  })
})
