/**
 * builtin:swarm 插件 SwarmWorkbenchPanel & SwarmPostPeekPopover DOM 交互测试：
 * 从 swarm-client-interactions.test.tsx 拆分以与 ToolDetail/Tray/回执卡用例并行运行。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { actClick, buttonByText, ensureHappyDom, flushMacrotask } from './helpers/dom-harness.js'
import { normalizeRightFrameParams } from '../src/lib/right-stage-model.js'
import { boardNavigation } from '../../plugins/src/swarm/client/model-tool-view.js'
import { deferred } from './helpers/fixtures.js'
import {
  DEFAULT_SWARM_CONVERSATIONS, T0, actionPairs, boardReadFixture, boardStatusFixture, boardViewFixture, clickSel, convSummary, coordConv,
  coordinatorIndexFixture, createSwarmDomHarness, expectMatches, makeBoardGroup, makeBoardMember, makeBoardPost,
  makeClosedBoard, selectSwarmGroupOption, toolDetailProps, workerConv,
  type SwarmMountHandle, type SwarmMountOptions,
} from './helpers/swarm-client-harness.js'

ensureHappyDom()

const e = React.createElement
const h = await createSwarmDomHarness()
const closedIndex = () => {
  const idx = coordinatorIndexFixture()
  ;((idx['groups'] as Array<{ status: string }>)[0]!).status = 'closed'
  return idx
}
const mountPanel = (
  fn: (m: SwarmMountHandle) => Promise<void> | void,
  opts?: SwarmMountOptions & { conversation?: ReturnType<typeof coordConv>; params?: Record<string, unknown> },
) => h.withMount(
  e(h.components.SwarmWorkbenchPanel, { conversation: opts?.conversation ?? coordConv(), ...(opts?.params ? { params: opts.params } : {}) }),
  fn, opts,
)

describe('swarm-client-panel-interactions', () => {
  test('SwarmWorkbenchPanel：实时 board-state 编排卡（成员行预览会话、自然 kind、worktree 事实、按需 board_read），Worker 会话同视图', async () => {
    h.stubBoard(boardViewFixture({ group: makeBoardGroup({ headSeq: 2 }) }))
    await mountPanel(async ({ host, spy, previews }) => {
      expectMatches(host.textContent ?? '', [/协同审改组/, /零回归完成鉴权改造/, /In progress/, /Handoff/, /helmx\/author/, /#2/])
      assert.ok(host.querySelector('.sw-panel-fallback-note') === null && host.querySelector('.sw-panel-members .helmx-exec-card') !== null)
      await clickSel(host, '.sw-panel-member-item .helmx-exec-card-main')
      assert.deepEqual(spy.openConversationInSplitCalls, [])
      assert.deepEqual(previews, [[52]], '排序后首个成员（verifier 排前）点击预览会话')
      assert.deepEqual(actionPairs(spy), [{ actionId: 'board_read', input: { groupId: 'grp-live', limit: 20 } }], '工作台仅按需拉取最近帖子窗口，不经 SSE 重复传输正文')
    })

    await mountPanel(({ host }) => { assert.match(host.textContent ?? '', /协同审改组/, 'Worker 看到所属编组同一视图') }, { conversation: workerConv(), ctx: { conversationId: 51 } })

    const closedBoard = boardViewFixture({ group: makeBoardGroup({ status: 'closed', headSeq: 2 }) })
    h.setStubState({ docs: { index: closedIndex(), 'board-badges': { byConversation: {} } }, sessionDocs: {} })
    await mountPanel(({ host }) => { expectMatches(host.textContent ?? '', [/Completed/, /协同审改组/]) }, {
      conversation: coordConv('主控（已结单）', ['swarm-coordinator-archived']),
      ctx: { callAction: async (id) => (id === 'board_status' ? boardStatusFixture(closedBoard) : boardReadFixture(closedBoard)) },
    })
  })

  test('SwarmWorkbenchPanel：断线保留看板，结单等待当前看板并重新确认', async () => {
    const board = boardViewFixture()
    const refreshed = deferred<unknown>()
    h.stubBoard(board)
    await mountPanel(async ({ host, spy }) => {
      await clickSel(host, '.sw-panel-close-btn')
      assert.ok(document.body.querySelector('.sw-close-dialog-confirm'))

      await act(async () => h.interruptBoardSubscription(50))
      assert.match(host.textContent ?? '', /协同审改组/)
      assert.ok(host.querySelector<HTMLButtonElement>('.sw-panel-close-btn')?.disabled)
      assert.ok(document.body.querySelector('.sw-close-dialog-confirm') === null)
      assert.ok(spy.actionCalls.some(call => call.actionId === 'board_status'))
      assert.ok(spy.actionCalls.every(call => call.actionId !== 'close_group'))

      await act(async () => refreshed.resolve(boardStatusFixture(board)))
      assert.equal(host.querySelector<HTMLButtonElement>('.sw-panel-close-btn')?.disabled, false)
      assert.ok(document.body.querySelector('.sw-close-dialog-confirm') === null)
    }, { ctx: { callAction: async id => id === 'board_status' ? refreshed.promise : boardReadFixture(board) } })
  })

  test('SwarmWorkbenchPanel：看板帖子正文按 Markdown 渲染，长帖折叠预览切片同样渲染且展开显示全文', async () => {
    const board = boardViewFixture()
    const posts = board['posts'] as Array<{ body: string }>
    posts[0]!.body = 'Implement **token refresh** in `src/auth.ts`.'
    posts[1]!.body = [
      'Token refresh **implemented**, see `src/auth.ts`:', '', '- 刷新令牌轮转', '- 过期容错与重试',
      '- 审计日志补齐', '- 并发场景回归', 'TAIL_MARKER_UNCOLLAPSED_ONLY', '- 文档同步', '- 变更摘要归档', 'END_OF_LONG_POST',
    ].join('\n')
    h.stubBoard(board)

    await mountPanel(async ({ host }) => {
      const bodyHosts = [...host.querySelectorAll<HTMLElement>('.sw-panel-post-text')]
      assert.equal(bodyHosts.length, 2, '两个帖子的正文容器')
      const [shortBody, longBody] = bodyHosts as [HTMLElement, HTMLElement]
      assert.ok(shortBody.querySelector('strong') !== null && shortBody.querySelector('code') !== null && !(shortBody.textContent ?? '').includes('**'))
      assert.ok(longBody.querySelector('strong') !== null && longBody.querySelector('code') !== null)
      assert.ok(!(longBody.textContent ?? '').includes('TAIL_MARKER_UNCOLLAPSED_ONLY') && !(longBody.textContent ?? '').includes('END_OF_LONG_POST'))
      const toggle = host.querySelector<HTMLButtonElement>('.sw-panel-post-toggle')!
      assert.ok(toggle !== null && toggle.getAttribute('aria-expanded') === 'false')
      await actClick(toggle)
      assert.equal(toggle.getAttribute('aria-expanded'), 'true')
      assert.ok((longBody.textContent ?? '').includes('TAIL_MARKER_UNCOLLAPSED_ONLY') && (longBody.textContent ?? '').includes('END_OF_LONG_POST'))
    })
  })

  test('SwarmWorkbenchPanel：无实时投影时显式 board_status 回退（含错误重试与完整记录 board_read），空态只读引导', async () => {
    const closedBoard = boardViewFixture({
      group: makeBoardGroup({ status: 'closed', headSeq: 2, retainedWorktrees: [{ memberName: 'author', nodeId: 'local', worktreeId: 'wt-author-1', branch: 'helmx/author', path: '/repo-wt/author', commitsAhead: 2 }] }),
    })
    h.setStubState({ docs: { index: closedIndex(), 'board-badges': { byConversation: {} } } })

    await mountPanel(async ({ host, spy }) => {
      expectMatches(host.textContent ?? '', [/Completed/, /snapshot/i, /helmx\/author/])
      assert.match(host.querySelector('.sw-panel-posts')?.textContent ?? '', /Token refresh implemented/)
      assert.deepEqual(actionPairs(spy), [
        { actionId: 'board_status', input: { groupId: 'grp-live' } }, { actionId: 'board_read', input: { groupId: 'grp-live', limit: 20 } },
      ])
      await clickSel(host, '.sw-panel-history-toggle')
      assert.deepEqual(spy.actionCalls.map((c) => c.actionId), ['board_status', 'board_read'])
    }, { ctx: { callAction: async (id) => id === 'board_status' ? boardStatusFixture(closedBoard) : boardReadFixture(closedBoard) } })

    await mountPanel(({ host }) => {
      const text = host.textContent ?? ''
      expectMatches(text, [/Failed to load swarm group status/, /group store offline/])
      assert.ok(!text.includes('In progress') && host.querySelector('.sw-panel .btn') !== null)
    }, { ctx: { callAction: async (id) => { if (id === 'board_status') throw new Error('group store offline'); return {} } } })

    await mountPanel(({ host }) => {
      expectMatches(host.textContent ?? '', [/No swarm group in this conversation/, /\/skill:swarm/])
    }, { conversation: convSummary(99, '普通会话'), ctx: { conversationId: 99 } })
  })

  test('SwarmWorkbenchPanel & SwarmPostPeekPopover：帖子头对偏离默认 wake 展示轻标签，默认 wake 不显示多余标签', async () => {
    h.stubBoard(boardViewFixture({
      group: makeBoardGroup({ objective: '验证 wake 偏离标识', headSeq: 4, createdAt: T0, updatedAt: T0 + 4000 }),
      posts: [
        makeBoardPost(1, { to: ['coordinator'], wake: false, kind: 'done', body: 'Passive done post.', createdAt: T0 + 1000 }),
        makeBoardPost(2, { from: 'verifier', to: ['author'], wake: true, kind: 'comment', refs: [1], body: 'Urgent comment citing #1.', createdAt: T0 + 2000 }),
        makeBoardPost(3, { to: ['verifier'], wake: true, kind: 'handoff', body: 'Default wake handoff.', createdAt: T0 + 3000 }),
        makeBoardPost(4, { from: 'verifier', to: ['coordinator'], wake: false, kind: 'comment', body: 'Default silent comment.', createdAt: T0 + 4000 }),
      ],
    }))
    await mountPanel(async ({ host }) => {
      const head = (seq: number) => host.querySelector<HTMLElement>(`.sw-panel-post[data-post-seq="${seq}"] .sw-panel-post-head`)!.textContent ?? ''
      assert.match(head(1), /未唤醒/); assert.match(head(2), /已唤醒/)
      assert.doesNotMatch(head(3), /未唤醒|已唤醒/); assert.doesNotMatch(head(4), /未唤醒|已唤醒/)

      await clickSel(host, '.sw-panel-post[data-post-seq="2"] .sw-panel-post-ref')
      const peek = host.querySelector<HTMLElement>('.sw-peek-popover')!
      const peekClose = peek.querySelector<HTMLButtonElement>('.sw-peek-close-btn')
      const peekLocate = peek.querySelector<HTMLButtonElement>('.sw-peek-locate-btn')
      assert.ok(peekClose !== null && peekLocate !== null && document.activeElement === peek && document.activeElement !== peekClose && document.activeElement !== peekLocate)
      assert.match(peek.querySelector('.sw-peek-head')?.textContent ?? '', /未唤醒/)
    }, { ctx: { locale: 'zh-CN' } })
  })

  test('SwarmWorkbenchPanel & SwarmToolDetail：中文态势本地化、成员短模型徽章、可点击 #seq 引用与主控结单弹窗（卡头零误触中止）', async () => {
    await h.withMount(
      e(h.components.SwarmToolDetail, toolDetailProps({
        callId: 'call-sw-1', toolName: 'swarm_switch_worker_model', input: { name: 'author', model: 'openai/gpt-5', prompt: 'Resume now' },
        result: 'Switched @author (#51) model to openai/gpt-5 and woke with brief #9.',
        presentationMeta: { workerConversationId: 51, memberName: 'author', model: 'openai/gpt-5', seq: 9 },
      })),
      ({ host }) => { expectMatches(host.textContent ?? '', [/成员模型/, /@author/, /#9/, /Resume now/]) },
      { ctx: { locale: 'zh-CN' } },
    )

    h.stubBoard(boardViewFixture({
      group: makeBoardGroup({ headSeq: 2, createdAt: Date.now() - 60_000 }),
      headline: { text: 'Active: @verifier', tone: 'info', kind: 'normal', targetMember: 'verifier' },
      posts: [
        makeBoardPost(1, { from: 'coordinator', to: ['author'], kind: 'brief', body: 'Implement token refresh in isolated worktree.', createdAt: 1100 }),
        makeBoardPost(2, { refs: [1], body: 'Review note referencing #1 on main board.', createdAt: 1500 }),
      ],
    }))
    await mountPanel(async ({ host, spy }) => {
      expectMatches(host.textContent ?? '', [/gpt-5/, /claude-sonnet-4-5/])
      assert.ok(host.querySelector('.sw-panel-channels') === null)
      // 成员元数据去重：「执行中：@verifier」可由成员卡状态灯读出，不再重复态势行；可写为缺省权限不标徽章，仅只读审阅成员标注
      assert.ok(host.querySelector('.sw-panel-headline') === null)
      const memberBadges = [...host.querySelectorAll('.sw-panel-member-item')].map((item) => [
        item.querySelector('.helmx-exec-card-title')?.textContent ?? '',
        item.querySelector('.helmx-exec-card-badges')?.textContent ?? '',
        item.querySelector('.helmx-exec-card-status .helmx-status-light')?.getAttribute('aria-label') ?? '',
      ])
      assert.deepEqual(memberBadges, [['@verifier', '只读审阅', '执行中'], ['@author', '', '已完成']])
      assert.doesNotMatch(host.textContent ?? '', /可写/)

      const refBtn = host.querySelector<HTMLButtonElement>('.sw-panel-post-ref')!
      assert.equal(refBtn.textContent, '#1')
      await actClick(refBtn)
      const peek = host.querySelector<HTMLElement>('.sw-peek-popover')!
      assert.ok(peek !== null)
      assert.match(peek.textContent ?? '', /#1/)

      await clickSel(peek, '.sw-peek-locate-btn')
      assert.ok(host.querySelector('.sw-peek-popover') === null)
      assert.equal(host.querySelector('.sw-panel-post-highlighted')?.getAttribute('data-post-seq'), '1')
      const jumpBackBtn = host.querySelector<HTMLButtonElement>('.sw-panel-jump-back-btn')!
      assert.match(jumpBackBtn.textContent ?? '', /返回 #2/)

      await actClick(jumpBackBtn)
      assert.equal(host.querySelector('.sw-panel-post-highlighted')?.getAttribute('data-post-seq'), '2')
      assert.ok(host.querySelector('.sw-panel-jump-back, .sw-panel-member-abort') === null)

      await clickSel(host, '.sw-panel-close-btn')
      const confirmBtn = document.body.querySelector<HTMLButtonElement>('.sw-close-dialog-confirm')!
      assert.ok(confirmBtn !== null)
      await actClick(confirmBtn)
      assert.deepEqual(spy.actionCalls.find((c) => c.actionId === 'close_group')?.input, { groupId: 'grp-live', keepWorktree: true, abortRunning: true })
    }, { ctx: { locale: 'zh-CN' } })

    await mountPanel(({ host }) => { assert.ok(host.querySelector('.sw-panel-member-abort, .sw-panel-close-btn') === null) }, { conversation: workerConv(), ctx: { conversationId: 51, locale: 'zh-CN' } })
  })

  test('SwarmWorkbenchPanel：正文内联 #seq 速览、浮卡内引用直接定位并返回原帖、早期截断帖按需 board_read 与缺帖如实提示', async () => {
    const longEarlyBody = Array.from({ length: 12 }, (_, i) => `Early constraint line ${i + 1}`).join('\n')
    const initialInlinePosts = [
      makeBoardPost(12, { refs: [2, 999], body: 'Implemented per #2 and bogus #999.', createdAt: T0 + 12_000 }),
      makeBoardPost(20, { from: 'verifier', to: ['author'], kind: 'review', refs: [12], body: 'Checked #12 thoroughly; inline `#77` stays code.', createdAt: T0 + 20_000 }),
    ]
    h.stubBoard(boardViewFixture({
      group: makeBoardGroup({ headSeq: 20, createdAt: T0, updatedAt: T0 + 20_000 }),
      posts: initialInlinePosts,
    }))

    let failNextRead = true
    await mountPanel(async ({ host, spy }) => {
      const inlineLink = host.querySelector<HTMLAnchorElement>('.sw-panel-post[data-post-seq="20"] a[href="#swarm-post-12"]')!
      assert.ok(inlineLink !== null && host.querySelector('a[href="#swarm-post-77"]') === null)
      await actClick(inlineLink)
      const peek = host.querySelector<HTMLElement>('.sw-peek-popover')!
      assert.match(peek.textContent ?? '', /Implemented per #2/)
      assert.deepEqual(spy.actionCalls.filter((c) => Array.isArray((c.input as { seqs?: unknown })?.seqs)), [])

      await clickSel(peek, 'a[href="#swarm-post-2"]', true)
      assert.ok(!host.querySelector('.sw-peek-popover'))
      const seqReads1 = spy.actionCalls.filter((c) => Array.isArray((c.input as { seqs?: unknown })?.seqs))
      assert.equal(seqReads1.length, 1)
      assert.deepEqual(seqReads1[0]!.input, { groupId: 'grp-live', seqs: [2] })
      assert.match(host.textContent ?? '', /temporary read failure/)
      await actClick(buttonByText(host, '重试')!)
      await flushMacrotask(0)

      assert.equal(spy.actionCalls.filter((c) => Array.isArray((c.input as { seqs?: unknown })?.seqs)).length, 2)
      assert.equal(host.querySelector('.sw-panel-post-highlighted')?.getAttribute('data-post-seq'), '2')
      await clickSel(host, '.sw-panel-post-highlighted .sw-panel-post-toggle')
      assert.match(host.querySelector('.sw-panel-post-highlighted')?.textContent ?? '', /Early constraint line 12/)
      await clickSel(host, '.sw-panel-jump-back-btn')
      assert.equal(host.querySelector('.sw-panel-post-highlighted')?.getAttribute('data-post-seq'), '20')
      assert.equal(host.querySelector('.sw-panel-history-toggle')?.getAttribute('aria-expanded'), 'false')
      await clickSel(host, '.sw-panel-post[data-post-seq="20"] a[href="#swarm-post-12"]')
      assert.ok(host.querySelector('.sw-peek-popover'))
      await clickSel(host, '.sw-peek-popover .sw-panel-post-ref[aria-label="定位到记录 #999"]')
      assert.ok(!host.querySelector('.sw-peek-popover'))
      assert.match(host.textContent ?? '', /未找到记录 #999/)
    }, {
      ctx: {
        locale: 'zh-CN',
        callAction: async (actionId, input) => {
          if (actionId !== 'board_read') return {}
          const inp = input as { seqs?: number[] }
          if (!Array.isArray(inp.seqs)) return { groupId: 'grp-live', headSeq: 20, posts: initialInlinePosts }
          if (failNextRead) { failNextRead = false; throw new Error('temporary read failure') }
          return { groupId: 'grp-live', headSeq: 20, posts: [makeBoardPost(2, { from: 'coordinator', to: ['all'], resolvedTargets: ['author', 'verifier'], kind: 'brief', body: longEarlyBody, createdAt: T0 + 2000 })] }
        },
      },
    })

    const emptyGroup = makeBoardGroup({ id: 'grp-empty', title: '新建待派工编组', objective: undefined, activeWorkerCount: 0, headSeq: 0, createdAt: T0, updatedAt: T0 })
    h.stubBoard(boardViewFixture({ group: emptyGroup, headline: { text: 'Group ready — dispatch peer roles to start collaboration', tone: 'info', kind: 'normal' }, members: [], posts: [], activeWorkingMembers: [] }), { workers: [], groups: [emptyGroup] })
    await mountPanel(({ host }) => { expectMatches(host.textContent ?? '', [/尚未派工成员。/, /编组已就绪/]) }, { ctx: { locale: 'zh-CN' } })

    const stubPost = (seq: number, body = `Post #${seq}`) => makeBoardPost(seq, { groupId: 'grp-long', refs: seq === 30 ? [12] : [], body, createdAt: T0 + seq * 1000 })
    const longGroup = makeBoardGroup({ id: 'grp-long', title: '长协同组', headSeq: 30, createdAt: T0, updatedAt: T0 + 30_000 })
    const initialLongPosts = Array.from({ length: 10 }, (_, i) => stubPost(21 + i, i === 9 ? 'Final check citing #12.' : `Recent #${21 + i}`))
    h.stubBoard(boardViewFixture({ group: longGroup, posts: initialLongPosts }), { workers: [], groups: [longGroup] })
    await mountPanel(async ({ host, spy }) => {
      assert.equal(host.querySelector('.sw-panel-post[data-post-seq="30"] .sw-panel-post-seq')?.getAttribute('title'), null)
      await clickSel(host, '.sw-panel-post[data-post-seq="30"] a[href="#swarm-post-12"]', true)
      assert.deepEqual(spy.actionCalls.find((c) => Array.isArray((c.input as { seqs?: unknown })?.seqs))?.input, { groupId: 'grp-long', seqs: [12] })
      await clickSel(host, '.sw-peek-locate-btn', true)
      assert.ok(host.querySelector('.sw-panel-post-highlighted[data-post-seq="12"]') !== null)
      assert.ok(host.querySelector('.sw-panel-load-earlier') !== null)
      await clickSel(host, '.sw-panel-load-earlier', true)
      assert.deepEqual(spy.actionCalls.at(-1)?.input, { groupId: 'grp-long', beforeSeq: 21, limit: 200 })
      assert.ok(host.querySelector('.sw-panel-load-earlier') === null && host.querySelector('.sw-panel-post[data-post-seq="1"]') !== null)
      await clickSel(host, '.sw-panel-jump-back-btn')
      assert.equal(host.querySelector('.sw-panel-post-highlighted')?.getAttribute('data-post-seq'), '30')
      assert.equal(host.querySelector('.sw-panel-history-toggle')?.getAttribute('aria-expanded'), 'false')
    }, {
      ctx: {
        locale: 'zh-CN',
        callAction: async (actionId, input) => {
          if (actionId !== 'board_read') return {}
          const inp = input as { seqs?: number[]; beforeSeq?: number }
          const posts = Array.isArray(inp.seqs) ? inp.seqs.map((s) => stubPost(s, `Early exact post #${s}`))
            : inp.beforeSeq !== undefined ? Array.from({ length: inp.beforeSeq - 1 }, (_, i) => stubPost(i + 1)) : initialLongPosts
          return { groupId: 'grp-long', headSeq: 30, posts }
        },
      },
    })
  })

  test('已结单组 250 条消息按游标翻页，定位早期引用后返回原页、偏移和焦点', async () => {
    const groupId = 'grp-live', headSeq = 250
    const status = boardStatusFixture(makeClosedBoard({ id: groupId, headSeq }))
    const messages = Array.from({ length: headSeq }, (_, i) => makeBoardPost(i + 1, { refs: i === 199 ? [12] : [] }))
    h.setStubState({ docs: { index: closedIndex() } })
    await mountPanel(async ({ host, spy }) => {
      host.classList.add('workbench-body')
      const rows = () => [...host.querySelectorAll<HTMLElement>('.sw-panel-post')]
      assert.equal(rows().length, 6)
      await clickSel(host, '.sw-panel-history-toggle')
      assert.equal(rows().length, 20)
      await clickSel(host, '.sw-panel-load-earlier')
      assert.equal(rows().length, 200)
      const origin = host.querySelector<HTMLElement>('[data-post-seq="200"]')!
      origin.getBoundingClientRect = () => new DOMRect(0, 90, 320, 50)
      await clickSel(origin, '.sw-panel-post-ref')
      await clickSel(host, '.sw-peek-locate-btn')
      assert.equal(host.querySelector('.sw-panel-post-highlighted')?.getAttribute('data-post-seq'), '12')
      assert.equal(rows().length, 201)
      host.scrollTop = 40
      origin.getBoundingClientRect = () => new DOMRect(0, 240, 320, 50)
      await clickSel(host, '.sw-panel-jump-back-btn')
      assert.equal(host.scrollTop, 190)
      assert.ok(document.activeElement === origin)
      assert.equal(rows().length, 200)
      assert.deepEqual(actionPairs(spy).slice(1).map(c => c.input), [
        { groupId, limit: 20 }, { groupId, limit: 200, beforeSeq: 231 }, { groupId, seqs: [12] },
      ])
      await clickSel(host, '.sw-panel-load-earlier')
      assert.equal(rows()[0]?.dataset.postSeq, '1')
      assert.equal(rows().at(-1)?.dataset.postSeq, '30')
    }, { ctx: { callAction: async (id, raw) => {
      if (id === 'board_status') return status
      assert.equal(id, 'board_read')
      const { beforeSeq = headSeq + 1, limit, seqs } = raw as { beforeSeq?: number; limit: number; seqs?: number[] }
      const posts = seqs ? messages.filter(p => seqs.includes(Number(p['seq']))) : messages.slice(0, beforeSeq - 1).slice(-limit)
      return { groupId, headSeq, posts, ...(beforeSeq > limit + 1 ? { nextBeforeSeq: beforeSeq - limit } : {}) }
    } } })
  })

  test('SwarmActiveTray & SwarmWorkbenchPanel 时间观测 DOM 渲染：共享时钟、阻塞 warn、首轮去重、多轮累计、黑板偏移与结单冻结', async () => {
    const NOW = T0 + 185_000
    h.stubBoard(boardViewFixture({
      group: makeBoardGroup({ title: '耗时协同组', objective: '验证实时与结单耗时渲染', activeWorkerCount: 4, headSeq: 3, createdAt: T0, updatedAt: T0 + 120_000 }),
      members: [
        makeBoardMember('blocker-w', 61, { createdAt: T0 + 1000, liveState: 'blocked', runDurationMs: 60_000, runStartedAt: NOW - 30_000, pendingAskSince: NOW - 25_000, turnCount: 1 }),
        makeBoardMember('first-turn', 62, { createdAt: T0 + 2000, liveState: 'working', runDurationMs: 0, runStartedAt: NOW - 12_000, turnCount: 0 }),
        makeBoardMember('multi-turn', 63, { createdAt: T0 + 3000, liveState: 'working', runDurationMs: 45_000, runStartedAt: NOW - 12_000, turnCount: 2 }),
        makeBoardMember('done-w', 64, { profileId: 'reviewer', access: 'readonly', readCursorSeq: 2, lastPostSeq: 2, createdAt: T0 + 4000, liveState: 'done', runDurationMs: 42_500, turnCount: 2 }),
        makeBoardMember('idle-zero', 65, { profileId: 'reviewer', access: 'readonly', createdAt: T0 + 5000, liveState: 'idle', runDurationMs: 0, turnCount: 0 }),
      ],
      posts: [
        makeBoardPost(1, { from: 'coordinator', to: ['blocker-w'], kind: 'brief', body: 'Initial task', createdAt: T0 + 15_000 }),
        makeBoardPost(2, { from: 'done-w', to: ['coordinator'], kind: 'done', refs: [1], body: 'Completed check', createdAt: T0 + 3_735_000 }),
      ],
      activeWorkingMembers: ['blocker-w', 'first-turn', 'multi-turn'],
    }))

    await h.withMount(e(h.components.SwarmActiveTray, { conversation: coordConv() }), async ({ host, spy, previews }) => {
      const toggleBtn = host.querySelector<HTMLButtonElement>('.sw-tray-bar-toggle')!
      assert.equal(toggleBtn.querySelector('.sw-tray-elapsed')?.textContent, '3m05s')
      assert.match(toggleBtn.getAttribute('title') ?? '', /端到端总耗时：3m05s/)
      await actClick(toggleBtn)
      assert.deepEqual([...host.querySelectorAll<HTMLElement>('.sw-tray-row-elapsed')].map((el) => [el.textContent, el.classList.contains('sw-tray-row-elapsed-warn')]), [['等待审批 25s', true], ['12s', false], ['12s', false]])
      await clickSel(host, '.sw-tray-row-main')
      assert.deepEqual(spy.openConversationInSplitCalls, [])
      assert.deepEqual(previews, [[61]])
    }, { ctx: { locale: 'zh-CN' }, conversations: DEFAULT_SWARM_CONVERSATIONS, serverNowMs: NOW })

    await mountPanel(({ host }) => {
      assert.equal(host.querySelector('.sw-panel-elapsed')?.textContent, '3m05s')
      const elapsedByName = new Map([...host.querySelectorAll<HTMLElement>('.sw-panel-member-item')].map((item) => [item.querySelector('.helmx-exec-card-title')?.textContent ?? '', item.querySelector<HTMLElement>('.sw-panel-member-elapsed')]))
      assert.deepEqual([elapsedByName.get('@blocker-w')?.textContent, elapsedByName.get('@blocker-w')?.classList.contains('sw-panel-member-elapsed-warn')], ['等待审批 25s', true])
      assert.deepEqual(['@first-turn', '@multi-turn', '@done-w'].map((k) => elapsedByName.get(k)?.textContent), ['12s', '12s', '42.5s'])
      assert.ok(elapsedByName.get('@idle-zero') === null && host.querySelectorAll('progress, [role="progressbar"]').length === 0)

      const post1 = host.querySelector<HTMLElement>('.sw-panel-post[data-post-seq="1"]')!
      const time1 = post1.querySelector<HTMLElement>('.sw-panel-post-time')
      assert.deepEqual([time1?.textContent, host.querySelector('.sw-panel-post[data-post-seq="2"] .sw-panel-post-time')?.textContent, post1.querySelector('.sw-panel-post-seq')?.getAttribute('title')], ['+00:15', '+1:02:15', null])
      assert.match(time1?.getAttribute('aria-label') ?? '', /^\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
    }, { ctx: { locale: 'zh-CN' }, conversations: DEFAULT_SWARM_CONVERSATIONS, serverNowMs: NOW })

    const closedBoard = makeClosedBoard(
      { id: 'grp-closed', title: '已结单耗时组', headSeq: 1, createdAt: T0, updatedAt: T0 + 125_000, closedAt: T0 + 125_000 },
      {
        members: [makeBoardMember('author', 901, { lifecycle: 'archived', archivedAt: T0 + 120_000, createdAt: T0 + 1000, liveState: 'missing', runDurationMs: 65_000, turnCount: 3 })],
        posts: [makeBoardPost(1, { groupId: 'grp-closed', to: ['coordinator'], kind: 'done', body: 'Archived result', createdAt: T0 + 120_000 })],
      },
    )
    h.setStubState({ docs: { index: { workers: [], groups: [closedBoard['group']] }, 'board-badges': { byConversation: {} } }, sessionDocs: {} })
    const closedConv = coordConv('主控（已结单）', ['swarm-coordinator-archived'])
    await mountPanel(({ host }) => {
      assert.deepEqual(['.sw-panel-elapsed', '.sw-panel-member-elapsed', '.sw-panel-post-time'].map((s) => host.querySelector(s)?.textContent), ['2m5s', '1m5s', '+02:00'])
    }, { conversation: closedConv, conversations: [closedConv], ctx: { locale: 'zh-CN', callAction: async (id) => (id === 'board_status' ? boardStatusFixture(closedBoard) : boardReadFixture(closedBoard)) } })
  })

  test('SwarmWorkbenchPanel：params.postSeq 深链高亮、uncleanedWorktrees 告警、发帖者 conversationId 与 model 徽章回退', async () => {
    h.stubBoard(boardViewFixture({
      group: makeBoardGroup({ objective: '验证 postSeq 深链定位', headSeq: 8, createdAt: 1000, updatedAt: 9000 }),
      posts: Array.from({ length: 8 }, (_, idx) => makeBoardPost(idx + 1, { from: idx === 0 ? 'coordinator' : 'author', kind: idx === 0 ? 'brief' : 'comment', body: `Post body #${idx + 1}` })),
    }))
    let normalized: Record<string, string> | undefined
    boardNavigation({ openWorkbench: (_id, params) => { normalized = normalizeRightFrameParams(params) } }, 'grp-live', 2).open()
    await mountPanel(({ host }) => {
      assert.ok(host.querySelector('.sw-panel-post[data-post-seq="2"]')?.classList.contains('sw-panel-post-highlighted'))
      assert.equal(host.querySelector('.sw-panel-post[data-post-seq="8"]')?.classList.contains('sw-panel-post-highlighted'), false)
    }, { params: normalized })

    h.stubBoard(boardViewFixture({
      group: makeBoardGroup({ objective: '验证非 Linux 结单提示', activeWorkerCount: 1, headSeq: 1, createdAt: 1000 }), activeWorkingMembers: [],
      posts: [makeBoardPost(1, { from: 'coordinator', to: ['author'], kind: 'brief', body: 'Work in worktree.', createdAt: 1000 })],
    }))
    await mountPanel(async ({ host, spy }) => {
      await clickSel(host, '.sw-panel-close-btn')
      await clickSel(document.body, '.sw-close-dialog-confirm')
      assert.ok(document.body.querySelector('.sw-close-dialog-confirm') === null)
      assert.deepEqual([spy.notifyCalls.length, spy.notifyCalls[0]!.tone], [1, 'warning'])
      assert.match(spy.notifyCalls[0]!.message, /--allow-unverified-usage/)
    }, {
      ctx: {
        locale: 'zh-CN',
        callAction: async (id) => id === 'close_group'
          ? { closed: true, groupId: 'grp-live', retainedWorktrees: [], uncleanedWorktrees: [{ memberName: 'author', nodeId: 'local', worktreeId: 'local:D:\\wt\\a', branch: 'helmx/spawn-1', path: 'D:\\wt\\a', reason: 'usage_unverifiable' }] }
          : {},
      },
    })

    const mdBoard = boardViewFixture()
    const mdPosts = mdBoard['posts'] as Array<Record<string, unknown>>
    mdPosts[0]!['body'] = 'Coordinator brief referencing #2 and [file](/repo/README.md).'
    mdPosts[1]!['body'] = 'Worker finding at [conversations.ts:137](/repo-wt/author/conversations.ts:137), see #1.'
    h.stubBoard(mdBoard)
    await mountPanel(async ({ host }) => {
      const seq1Body = host.querySelector<HTMLElement>('.sw-panel-post[data-post-seq="1"] .sw-panel-post-text')!
      const seq2Body = host.querySelector<HTMLElement>('.sw-panel-post[data-post-seq="2"] .sw-panel-post-text')!
      assert.deepEqual([seq1Body.getAttribute('data-md-conv-id'), seq2Body.getAttribute('data-md-conv-id')], ['50', '51'])
      await clickSel(seq2Body, 'a[href="#swarm-post-1"]')
      assert.equal(host.querySelector('.sw-peek-popover .sw-panel-post-text')?.getAttribute('data-md-conv-id'), '50')
    })

    h.stubBoard(boardViewFixture({ members: (boardViewFixture()['members'] as Array<Record<string, unknown>>).map(({ model: _m, ...rest }) => rest) }))
    await mountPanel(({ host }) => {
      const rows = [...host.querySelectorAll('.sw-panel-member-item')]
      assert.ok(rows.length === 2 && rows[0]!.querySelector('.helmx-model-badge') === null)
      const authorBadge = rows[1]!.querySelector('.helmx-model-badge')!
      assert.deepEqual([authorBadge.textContent, authorBadge.getAttribute('title')], ['gemini-2.5-pro·high', 'google/gemini-2.5-pro · thinking: high'])
    }, {
      ctx: { locale: 'zh-CN' },
      conversations: [
        coordConv('主控协同任务'),
        convSummary(51, 'author 工作区', { tags: ['swarm-worker'], status: 'working', model: 'google/gemini-2.5-pro', thinkingLevel: 'high' }),
        convSummary(52, 'verifier 审阅', { tags: ['swarm-worker'], model: '   ' }),
      ],
    })
  })

  test('SwarmWorkbenchPanel：主控多组切换、同名时间消歧、闭组切组清旧态与历史组 board_read/peek 不串组', async () => {
    const liveBoard = boardViewFixture({ group: makeBoardGroup({ title: '重复标题任务', objective: '当前活跃编组', headSeq: 2, createdAt: T0 + 120_000, updatedAt: T0 + 125_000 }) })
    const oldPosts = Array.from({ length: 8 }, (_, idx) => makeBoardPost(idx + 1, {
      groupId: 'grp-old-1', from: idx === 0 ? 'coordinator' : 'author', to: ['coordinator'], kind: idx === 0 ? 'brief' : 'done',
      refs: idx === 7 ? [1] : [], body: idx === 0 ? 'Historical post #1 body' : `Historical post #${idx + 1}`, createdAt: T0 + idx * 1000,
    }))
    const oldBoard1 = makeClosedBoard(
      { id: 'grp-old-1', title: '重复标题任务', objective: '历史组一号目标', headSeq: 8, createdAt: T0, updatedAt: T0 + 10_000, closedAt: T0 + 10_000 },
      { members: [makeBoardMember('author', 801, { lifecycle: 'archived', readCursorSeq: 8, createdAt: T0, liveState: 'missing' })], posts: oldPosts.slice(-4) },
    )
    const oldBoard2 = makeClosedBoard(
      { id: 'grp-old-2', title: '更早历史组二号', objective: '历史组二号目标', headSeq: 1, createdAt: T0 - 60_000, updatedAt: T0 - 50_000, closedAt: T0 - 50_000 },
      { posts: [makeBoardPost(1, { groupId: 'grp-old-2', from: 'coordinator', to: ['all'], resolvedTargets: [], wake: false, kind: 'comment', body: 'Group 2 sole record', createdAt: T0 - 55_000 })] },
    )
    h.stubBoard(liveBoard, { workers: coordinatorIndexFixture()['workers'], groups: [liveBoard['group'], oldBoard1['group'], oldBoard2['group']] })

    const gateStatus2 = deferred<unknown>()
    await mountPanel(async ({ host, spy }) => {
      assert.deepEqual(actionPairs(spy), [{ actionId: 'board_read', input: { groupId: 'grp-live', limit: 20 } }])
      const options = await selectSwarmGroupOption(host, (el) => Boolean(el.textContent?.includes('重复标题任务') && el.textContent?.includes('已结单')), true)
      const texts = options.map((el) => el.textContent ?? '')
      assert.ok(options.length === 3 && texts[0]!.includes('·') && texts[1]!.includes('·') && !texts[2]!.includes('· '))
      assert.match(host.textContent ?? '', /历史组一号目标/)
      assert.ok(host.querySelector('.sw-panel-close-btn, .sw-panel-member-abort') === null)

      await clickSel(host, '.sw-panel-post[data-post-seq="8"] .sw-panel-post-ref', true)
      assert.deepEqual(spy.actionCalls.filter((c) => c.actionId === 'board_read' && (c.input as { groupId?: string })?.groupId === 'grp-old-1').map((c) => c.input), [{ groupId: 'grp-old-1', limit: 20 }, { groupId: 'grp-old-1', seqs: [1] }])

      await clickSel(host, '.sw-panel-history-toggle', true)
      await clickSel(host, '.sw-panel-load-earlier', true)
      assert.deepEqual(actionPairs(spy).at(-1), { actionId: 'board_read', input: { groupId: 'grp-old-1', beforeSeq: 5, limit: 200 } })
      assert.match(host.querySelector('.sw-panel-posts')?.textContent ?? '', /Historical post #1 body/)

      await selectSwarmGroupOption(host, (el) => Boolean(el.textContent?.includes('更早历史组二号')))
      assert.ok(!(host.textContent ?? '').includes('历史组一号目标') && host.querySelector('.sw-panel-switcher') !== null)

      await act(async () => { gateStatus2.resolve(boardStatusFixture(oldBoard2)) })
      await flushMacrotask(0)
      expectMatches(host.textContent ?? '', [/历史组二号目标/, /Group 2 sole record/])

      const statusCallsBeforeBack = spy.actionCalls.filter((c) => c.actionId === 'board_status').length
      await selectSwarmGroupOption(host, (el) => Boolean(el.textContent?.includes('进行中')))
      assert.match(host.textContent ?? '', /当前活跃编组/)
      assert.equal(spy.actionCalls.filter((c) => c.actionId === 'board_status').length, statusCallsBeforeBack)
    }, {
      ctx: {
        locale: 'zh-CN',
        callAction: async (actionId, input) => {
          const inp = input as { groupId?: string; seqs?: number[]; beforeSeq?: number }
          if (actionId === 'board_status') return inp.groupId === 'grp-old-1' ? boardStatusFixture(oldBoard1) : inp.groupId === 'grp-old-2' ? gateStatus2.promise : {}
          if (actionId === 'board_read' && inp.groupId === 'grp-live') return { groupId: 'grp-live', headSeq: 2, posts: liveBoard['posts'] }
          if (actionId === 'board_read' && inp.groupId === 'grp-old-1') return { groupId: 'grp-old-1', headSeq: 8, posts: Array.isArray(inp.seqs) ? oldPosts.filter((p) => inp.seqs!.includes(p['seq'] as number)) : inp.beforeSeq ? oldPosts.slice(0, 4) : oldPosts.slice(-4) }
          if (actionId === 'board_read' && inp.groupId === 'grp-old-2') return boardReadFixture(oldBoard2)
          return {}
        },
      },
    })
  })

  test('SwarmWorkbenchPanel：消费 params.groupId 跨组延迟聚焦 postSeq、无 postSeq 切组、手动切组取消待聚焦与 404 可切回恢复', async () => {
    const liveBoard = boardViewFixture({ group: makeBoardGroup({ title: '活跃组', objective: '活跃组目标', activeWorkerCount: 1, headSeq: 2, createdAt: 2000 }) })
    const oldPosts = Array.from({ length: 8 }, (_, idx) => makeBoardPost(idx + 1, { groupId: 'grp-old', to: ['coordinator'], kind: 'comment', body: `Old group post #${idx + 1}`, createdAt: 1000 + idx * 100 }))
    const oldBoard = makeClosedBoard({ id: 'grp-old', title: '历史组', objective: '历史组目标', headSeq: 8, createdAt: 1000, updatedAt: 1900, closedAt: 1900 }, { posts: oldPosts })
    h.stubBoard(liveBoard, { workers: [], groups: [liveBoard['group'], oldBoard['group']] })

    let resolveOldStatus: ((v: unknown) => void) | undefined
    let setPanelParams!: (next?: Record<string, unknown>) => void
    function HarnessHost() {
      const [params, setParams] = React.useState<Record<string, unknown> | undefined>(undefined)
      React.useLayoutEffect(() => { setPanelParams = setParams }, [])
      return e(h.components.SwarmWorkbenchPanel, { conversation: coordConv(), ...(params !== undefined ? { params } : {}) })
    }

    await h.withMount(e(HarnessHost), async ({ host }) => {
      assert.match(host.textContent ?? '', /活跃组目标/)
      await act(async () => { setPanelParams({ groupId: 'grp-old', postSeq: '2' }) })
      assert.ok(host.querySelector('.sw-panel-post[data-post-seq="2"]') === null)
      await act(async () => { resolveOldStatus?.(boardStatusFixture(oldBoard)) })
      await flushMacrotask(0)
      assert.ok(host.querySelector('.sw-panel-post[data-post-seq="2"]')?.classList.contains('sw-panel-post-highlighted'))

      await act(async () => { setPanelParams({ groupId: 'grp-live' }) })
      assert.match(host.textContent ?? '', /活跃组目标/)
      assert.ok(host.querySelector('.sw-panel-post-highlighted') === null)

      await act(async () => { setPanelParams({ groupId: 'grp-old', postSeq: '2' }) })
      await selectSwarmGroupOption(host, (el) => Boolean(el.textContent?.includes('Active')))
      await selectSwarmGroupOption(host, (el) => Boolean(el.textContent?.includes('历史组')))
      await act(async () => { resolveOldStatus?.(boardStatusFixture(oldBoard)) })
      await flushMacrotask(0)
      assert.ok(host.querySelector('.sw-panel-post-highlighted') === null)

      await act(async () => { setPanelParams({ groupId: 'grp-missing' }) })
      await flushMacrotask(0)
      assert.match(host.textContent ?? '', /404/)
      await selectSwarmGroupOption(host, (el) => Boolean(el.textContent?.includes('Active')))
      assert.match(host.textContent ?? '', /活跃组目标/)
    }, {
      ctx: {
        callAction: async (actionId, input) => {
          const inp = input as { groupId?: string }
          if (actionId === 'board_status') {
            if (inp.groupId === 'grp-old') return await new Promise((r) => { resolveOldStatus = r })
            if (inp.groupId === 'grp-missing') throw new Error('group grp-missing not found (404)')
          }
          return actionId === 'board_read' && inp.groupId === 'grp-old' ? { groupId: 'grp-old', headSeq: 8, posts: oldPosts } : {}
        },
      },
    })
  })

  test('SwarmWorkbenchPanel：全局结单组达 50 上限时按需调 list_groups 补全被挤出历史组，归档 Worker 不触发 list_groups', async () => {
    const fiftyClosed = Array.from({ length: 50 }, (_, idx) =>
      makeBoardGroup({ id: `grp-other-${idx + 1}`, title: `Other ${idx + 1}`, coordinatorConversationId: 1000 + idx, status: 'closed', activeWorkerCount: 0, headSeq: 1, createdAt: 10_000 + idx, updatedAt: 10_000 + idx, closedAt: 10_000 + idx }),
    )
    const liveGroup = makeBoardGroup({ title: '当前组', activeWorkerCount: 1, headSeq: 1, createdAt: 20_000, updatedAt: 20_000 })
    const evictedBoard = makeClosedBoard({ id: 'grp-evicted', title: '被挤出全局索引的历史组', objective: '验证 list_groups 兜底回看', headSeq: 1, createdAt: 1000, updatedAt: 1500, closedAt: 1500 }, { posts: [] })
    h.stubBoard(boardViewFixture({ group: liveGroup }), { workers: [], groups: [liveGroup, ...fiftyClosed] })

    await mountPanel(async ({ host, spy }) => {
      await flushMacrotask(0)
      assert.deepEqual(actionPairs(spy), [
        { actionId: 'list_groups', input: { coordinatorConversationId: 50 } },
        { actionId: 'board_read', input: { groupId: 'grp-live', limit: 20 } },
      ])
      await selectSwarmGroupOption(host, (el) => Boolean(el.textContent?.includes('被挤出全局索引的历史组')), true)
      assert.match(host.textContent ?? '', /验证 list_groups 兜底回看/)
    }, {
      ctx: {
        callAction: async (actionId, input) => {
          if (actionId === 'list_groups') {
            return {
              groups: [
                { groupId: 'grp-live', title: '当前组', status: 'active', coordinatorConversationId: 50, headSeq: 1, memberCount: 1, activeMemberCount: 1, activeWorkingMembers: [], retainedWorktreeCount: 0, createdAt: 20_000 },
                { groupId: 'grp-evicted', title: '被挤出全局索引的历史组', status: 'closed', coordinatorConversationId: 50, headSeq: 1, memberCount: 0, activeMemberCount: 0, activeWorkingMembers: [], retainedWorktreeCount: 0, createdAt: 1000, closedAt: 1500 },
              ],
            }
          }
          if (actionId === 'board_read' && (input as { groupId?: string }).groupId === 'grp-live') return { groupId: 'grp-live', headSeq: 1, posts: [] }
          return actionId === 'board_status' && (input as { groupId?: string }).groupId === 'grp-evicted' ? boardStatusFixture(evictedBoard) : boardReadFixture(evictedBoard)
        },
      },
    })

    await mountPanel(async ({ spy }) => {
      await flushMacrotask(0)
      assert.equal(spy.actionCalls.some((c) => c.actionId === 'list_groups'), false)
    }, { conversation: workerConv(88, '归档成员', ['swarm-worker-archived']), ctx: { conversationId: 88, callAction: async (id) => (id === 'board_status' ? boardStatusFixture(evictedBoard) : boardReadFixture(evictedBoard)) } })
  })

  test('SwarmActiveTray 零 board_read，SwarmWorkbenchPanel 随 board-state.headSeq 推进仅按 sinceSeq 增量拉新帖', async () => {
    const post1 = makeBoardPost(1, { from: 'coordinator', to: ['author'], kind: 'brief', body: 'Initial brief', createdAt: T0 + 1000 })
    const post2 = makeBoardPost(2, { from: 'author', to: ['verifier'], kind: 'handoff', refs: [1], body: 'Ready for review', createdAt: T0 + 2000 })
    const post3 = makeBoardPost(3, { from: 'verifier', to: ['coordinator'], kind: 'done', refs: [2], body: 'Approved #3 incremental', createdAt: T0 + 3000 })
    const baseBoard = boardViewFixture({ group: makeBoardGroup({ headSeq: 2, createdAt: T0 }), posts: [post1, post2] })
    h.stubBoard(baseBoard)

    await h.withMount(e(h.components.SwarmActiveTray, { conversation: coordConv() }), ({ spy, subscribedSessionKeys }) => {
      assert.deepEqual(subscribedSessionKeys, [{ pluginId: 'builtin:swarm', docName: 'board-state', conversationId: 50 }])
      assert.deepEqual(spy.actionCalls, [], '主对话常驻底栏绝不拉取 board_read 帖子列表')
    })

    await mountPanel(async ({ host, spy }) => {
      assert.deepEqual(actionPairs(spy), [{ actionId: 'board_read', input: { groupId: 'grp-live', limit: 20 } }])
      assert.match(host.textContent ?? '', /Ready for review/)
      await act(async () => {
        h.stubBoard(boardViewFixture({ group: makeBoardGroup({ headSeq: 3, createdAt: T0 }), posts: [post1, post2, post3] }))
      })
      await flushMacrotask(0)
      assert.deepEqual(actionPairs(spy), [
        { actionId: 'board_read', input: { groupId: 'grp-live', limit: 20 } },
        { actionId: 'board_read', input: { groupId: 'grp-live', sinceSeq: 2, limit: 1 } },
      ])
      assert.match(host.textContent ?? '', /Approved #3 incremental/)
    })
  })

  test('serializes overlapping head updates and continues a byte-limited forward page from the returned cursor', async () => {
    const posts = Array.from({ length: 5 }, (_, i) => makeBoardPost(i + 1, { body: `Forward item ${i + 1}` }))
    const boardAt = (headSeq: number) => boardViewFixture({ group: makeBoardGroup({ headSeq }), posts: posts.slice(0, headSeq) })
    h.stubBoard(boardAt(2))
    const firstForward = deferred<{ groupId: string; headSeq: number; posts: unknown[]; nextSinceSeq: number }>()
    await mountPanel(async ({ host, spy }) => {
      await act(async () => { h.stubBoard(boardAt(4)) })
      await act(async () => { h.stubBoard(boardAt(5)) })
      assert.deepEqual(actionPairs(spy), [
        { actionId: 'board_read', input: { groupId: 'grp-live', limit: 20 } },
        { actionId: 'board_read', input: { groupId: 'grp-live', sinceSeq: 2, limit: 2 } },
      ])
      await act(async () => { firstForward.resolve({ groupId: 'grp-live', headSeq: 5, posts: [posts[2]], nextSinceSeq: 3 }) })
      assert.deepEqual(actionPairs(spy).at(-1)?.input, { groupId: 'grp-live', sinceSeq: 3, limit: 2 })
      assert.deepEqual(Array.from(host.querySelectorAll('.sw-panel-post')).map((row) => row.getAttribute('data-post-seq')), ['1', '2', '3', '4', '5'])
    }, { ctx: { callAction: async (action, raw) => {
      if (action !== 'board_read') return {}
      const { sinceSeq } = raw as { sinceSeq?: number }
      if (sinceSeq === 2) return firstForward.promise
      return { groupId: 'grp-live', headSeq: sinceSeq === undefined ? 2 : 5, posts: sinceSeq === undefined ? posts.slice(0, 2) : posts.slice(3) }
    } } })
  })

})
