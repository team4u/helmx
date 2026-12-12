/**
 * builtin:swarm 插件 SwarmWorkbenchPanel & SwarmPostPeekPopover DOM 交互测试：
 * 从 swarm-client-interactions.test.tsx 拆分以与 ToolView/Tray/回执卡用例并行运行。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { actClick, buttonByText, ensureHappyDom, flushMacrotask } from './helpers/dom-harness.js'
import { deferred } from './helpers/fixtures.js'
import {
  DEFAULT_SWARM_CONVERSATIONS,
  boardViewFixture,
  convSummary,
  coordinatorIndexFixture,
  createSwarmDomHarness,
  makeBoardGroup,
  makeBoardMember,
  makeBoardPost,
  selectSwarmGroupOption,
  toolViewProps,
  type SwarmDomHarness,
} from './helpers/swarm-client-harness.js'

ensureHappyDom()

const e = React.createElement
let h: SwarmDomHarness
const coordConv = (title = '主控', tags = ['swarm-coordinator']) => convSummary(50, title, { tags })
const workerConv = (id = 51, title = 'author', tags = ['swarm-worker']) => convSummary(id, title, { tags })

function stubLiveBoard(board: Record<string, unknown>, index: Record<string, unknown> = coordinatorIndexFixture()) {
  h.setStubState({
    docs: { index, 'board-badges': { byConversation: {} } },
    sessionDocs: { 'builtin:swarm/board-view/50': board },
  })
}

describe('swarm-client-panel-interactions', () => {
  beforeAll(async () => {
    h = await createSwarmDomHarness()
  })
  afterEach(() => {
    h?.resetDefaultStubs()
  })
  afterAll(() => {
    h?.dispose()
  })

  test('SwarmWorkbenchPanel：实时 board-view 编排卡（成员行开抽屉、自然 kind、worktree 事实），Worker 会话同视图', async () => {
    stubLiveBoard(boardViewFixture())
    const spy = h.makeSpyCtx({ conversationId: 50 })
    await h.withMount(spy, e(h.components.SwarmWorkbenchPanel, { conversation: coordConv() }), async ({ host }) => {
      const text = host.textContent ?? ''
      for (const re of [/协同审改组/, /零回归完成鉴权改造/, /In progress/, /Handoff/, /helmx\/author/, /#2/]) {
        assert.match(text, re)
      }
      assert.equal(host.querySelector('.sw-panel-fallback-note') !== null, false, '实时模式不标注快照来源')
      assert.ok(host.querySelector('.sw-panel-members .helmx-exec-card') !== null)
      await actClick(host.querySelector<HTMLButtonElement>('.sw-panel-member-item .helmx-exec-card-main')!)
      assert.deepEqual(spy.drawerCalls, [52], '排序后首个成员（verifier 排前）点击打开抽屉')
      assert.deepEqual(spy.actionCalls, [], '纯实时投影不触发动作调用')
    })

    await h.withMount(
      h.makeSpyCtx({ conversationId: 51 }),
      e(h.components.SwarmWorkbenchPanel, { conversation: workerConv() }),
      ({ host }) => {
        assert.match(host.textContent ?? '', /协同审改组/, 'Worker 看到所属编组同一视图')
      },
    )

    const closedIndex = coordinatorIndexFixture()
    ;((closedIndex['groups'] as Array<{ status: string }>)[0]!).status = 'closed'
    const closedBoard = boardViewFixture({ group: makeBoardGroup({ status: 'closed' }) })
    h.setStubState({ docs: { index: closedIndex, 'board-badges': { byConversation: {} } }, sessionDocs: {} })
    const archivedSpy = h.makeSpyCtx({
      conversationId: 50,
      callAction: async (actionId) => (actionId === 'board_status' ? closedBoard : {}),
    })
    await h.withMount(
      archivedSpy,
      e(h.components.SwarmWorkbenchPanel, {
        conversation: coordConv('主控（已结单）', ['swarm-coordinator-archived']),
      }),
      ({ host }) => {
        assert.match(host.textContent ?? '', /Completed/, '历史主控看到已完成编排卡')
        assert.match(host.textContent ?? '', /协同审改组/)
      },
    )
  })

  test('SwarmWorkbenchPanel：看板帖子正文按 Markdown 渲染，长帖折叠预览切片同样渲染且展开显示全文', async () => {
    const board = boardViewFixture()
    const posts = board['posts'] as Array<{ body: string }>
    posts[0]!.body = 'Implement **token refresh** in `src/auth.ts`.'
    posts[1]!.body = [
      'Token refresh **implemented**, see `src/auth.ts`:',
      '',
      '- 刷新令牌轮转',
      '- 过期容错与重试',
      '- 审计日志补齐',
      '- 并发场景回归',
      'TAIL_MARKER_UNCOLLAPSED_ONLY',
      '- 文档同步',
      '- 变更摘要归档',
      'END_OF_LONG_POST',
    ].join('\n')
    stubLiveBoard(board)

    await h.withMount(
      h.makeSpyCtx({ conversationId: 50 }),
      e(h.components.SwarmWorkbenchPanel, { conversation: coordConv() }),
      async ({ host }) => {
        const bodyHosts = [...host.querySelectorAll<HTMLElement>('.sw-panel-post-text')]
        assert.ok(bodyHosts.length === 2, '两个帖子的正文容器')

        const [shortBody, longBody] = bodyHosts as [HTMLElement, HTMLElement]
        assert.ok(shortBody.querySelector('strong') !== null)
        assert.ok(shortBody.querySelector('code') !== null)
        assert.ok(!(shortBody.textContent ?? '').includes('**'))

        assert.ok(longBody.querySelector('strong') !== null)
        assert.ok(longBody.querySelector('code') !== null)
        assert.ok(!(longBody.textContent ?? '').includes('TAIL_MARKER_UNCOLLAPSED_ONLY'))
        assert.ok(!(longBody.textContent ?? '').includes('END_OF_LONG_POST'))

        const toggle = host.querySelector<HTMLButtonElement>('.sw-panel-post-toggle')
        assert.ok(toggle !== null)
        assert.ok(toggle.getAttribute('aria-expanded') === 'false')
        await actClick(toggle)
        assert.ok(toggle.getAttribute('aria-expanded') === 'true')
        assert.ok((longBody.textContent ?? '').includes('TAIL_MARKER_UNCOLLAPSED_ONLY'))
        assert.ok((longBody.textContent ?? '').includes('END_OF_LONG_POST'))
      },
    )
  })

  test('SwarmWorkbenchPanel：无实时投影时显式 board_status 回退（含错误重试与完整记录 board_read），空态只读引导', async () => {
    const closedIndex = coordinatorIndexFixture()
    ;((closedIndex['groups'] as Array<{ status: string }>)[0]!).status = 'closed'
    const closedBoard = boardViewFixture({
      group: makeBoardGroup({
        status: 'closed',
        retainedWorktrees: [
          {
            memberName: 'author',
            nodeId: 'local',
            worktreeId: 'wt-author-1',
            branch: 'helmx/author',
            path: '/repo-wt/author',
            commitsAhead: 2,
          },
        ],
      }),
    })
    h.setStubState({ docs: { index: closedIndex, 'board-badges': { byConversation: {} } } })

    const actionLog: string[] = []
    const spy = h.makeSpyCtx({
      conversationId: 50,
      callAction: async (actionId) => {
        actionLog.push(actionId)
        if (actionId === 'board_status') return closedBoard
        if (actionId === 'board_read') return { groupId: 'grp-live', headSeq: 3, posts: closedBoard['posts'] }
        return {}
      },
    })
    await h.withMount(spy, e(h.components.SwarmWorkbenchPanel, { conversation: coordConv() }), async ({ host }) => {
      const text = host.textContent ?? ''
      assert.match(text, /Completed/)
      assert.match(text, /snapshot/i)
      assert.match(text, /helmx\/author/)
      assert.deepEqual(spy.actionCalls.map((c) => c.actionId).concat(actionLog), ['board_status'])

      await actClick(host.querySelector<HTMLButtonElement>('.sw-panel-history-toggle')!)
      assert.deepEqual(actionLog, ['board_status', 'board_read'])
    })

    const failSpy = h.makeSpyCtx({
      conversationId: 50,
      callAction: async (actionId) => {
        if (actionId === 'board_status') throw new Error('group store offline')
        return {}
      },
    })
    await h.withMount(failSpy, e(h.components.SwarmWorkbenchPanel, { conversation: coordConv() }), ({ host }) => {
      const text = host.textContent ?? ''
      assert.match(text, /Failed to load swarm group status/)
      assert.match(text, /group store offline/)
      assert.equal(text.includes('In progress'), false)
      assert.ok(host.querySelector('.sw-panel .btn') !== null)
    })

    await h.withMount(
      h.makeSpyCtx({ conversationId: 99 }),
      e(h.components.SwarmWorkbenchPanel, { conversation: convSummary(99, '普通会话') }),
      ({ host }) => {
        assert.match(host.textContent ?? '', /No swarm group in this conversation/)
        assert.match(host.textContent ?? '', /\/skill:swarm/)
      },
    )
  })

  test('SwarmWorkbenchPanel & SwarmPostPeekPopover：帖子头对偏离默认 wake 展示轻标签，默认 wake 不显示多余标签', async () => {
    const T0 = 1_700_000_000_000
    stubLiveBoard(
      boardViewFixture({
        group: makeBoardGroup({ objective: '验证 wake 偏离标识', headSeq: 4, createdAt: T0, updatedAt: T0 + 4000 }),
        posts: [
          makeBoardPost(
            1,
            { to: ['coordinator'], wake: false, kind: 'done', body: 'Passive done post.', createdAt: T0 + 1000 },
          ),
          makeBoardPost(
            2,
            {
              from: 'verifier',
              to: ['author'],
              wake: true,
              kind: 'comment',
              refs: [1],
              body: 'Urgent comment citing #1.',
              createdAt: T0 + 2000,
            },
          ),
          makeBoardPost(
            3,
            { to: ['verifier'], wake: true, kind: 'handoff', body: 'Default wake handoff.', createdAt: T0 + 3000 },
          ),
          makeBoardPost(
            4,
            {
              from: 'verifier',
              to: ['coordinator'],
              wake: false,
              kind: 'comment',
              body: 'Default silent comment.',
              createdAt: T0 + 4000,
            },
          ),
        ],
      }),
    )

    await h.withMount(
      h.makeSpyCtx({ conversationId: 50, locale: 'zh-CN' }),
      e(h.components.SwarmWorkbenchPanel, { conversation: coordConv() }),
      async ({ host }) => {
        const head = (seq: number) =>
          host.querySelector<HTMLElement>(`.sw-panel-post[data-post-seq="${seq}"] .sw-panel-post-head`)!.textContent ?? ''
        assert.match(head(1), /未唤醒/)
        assert.match(head(2), /已唤醒/)
        assert.doesNotMatch(head(3), /未唤醒|已唤醒/)
        assert.doesNotMatch(head(4), /未唤醒|已唤醒/)

        await actClick(host.querySelector<HTMLButtonElement>('.sw-panel-post[data-post-seq="2"] .sw-panel-post-ref')!)
        const peek = host.querySelector<HTMLElement>('.sw-peek-popover')!
        const peekClose = peek.querySelector<HTMLButtonElement>('.sw-peek-close-btn')
        const peekLocate = peek.querySelector<HTMLButtonElement>('.sw-peek-locate-btn')
        assert.ok(peekClose !== null && peekLocate !== null)
        assert.ok(document.activeElement === peek, '打开速览浮卡应聚焦浮卡容器本身')
        assert.ok(document.activeElement !== peekClose && document.activeElement !== peekLocate)
        assert.match(peek.querySelector('.sw-peek-head')?.textContent ?? '', /未唤醒/)
      },
    )
  })

  test('SwarmWorkbenchPanel & SwarmToolView：中文态势本地化、成员短模型徽章、可点击 #seq 引用与主控结单弹窗（卡头零误触中止）', async () => {
    await h.withMount(
      h.makeSpyCtx({ conversationId: 50, locale: 'zh-CN' }),
      e(
        h.components.SwarmToolView,
        toolViewProps({
          callId: 'call-sw-1',
          toolName: 'swarm_switch_worker_model',
          input: { name: 'author', model: 'openai/gpt-5', prompt: 'Resume now' },
          result: 'Switched @author (#51) model to openai/gpt-5 and woke with brief #9.',
          presentationMeta: { workerConversationId: 51, memberName: 'author', model: 'openai/gpt-5', seq: 9 },
        }),
      ),
      ({ host }) => {
        const text = host.textContent ?? ''
        assert.match(text, /切换成员模型/)
        assert.match(text, /@author/)
        assert.match(text, /#9/)
      },
    )

    stubLiveBoard(
      boardViewFixture({
        group: makeBoardGroup({ headSeq: 2, createdAt: Date.now() - 60_000 }),
        headline: { text: 'Active: @verifier', tone: 'info', kind: 'normal', targetMember: 'verifier' },
        posts: [
          makeBoardPost(
            1,
            {
              from: 'coordinator',
              to: ['author'],
              kind: 'brief',
              body: 'Implement token refresh in isolated worktree.',
              createdAt: 1100,
            },
          ),
          makeBoardPost(2, { refs: [1], body: 'Review note referencing #1 on main board.', createdAt: 1500 }),
        ],
      }),
    )

    const coordSpy = h.makeSpyCtx({ conversationId: 50, locale: 'zh-CN' })
    await h.withMount(coordSpy, e(
      h.components.SwarmWorkbenchPanel,
      { conversation: coordConv() },
    ), async ({ host }) => {
      const text = host.textContent ?? ''
      assert.match(text, /执行中：@verifier/)
      assert.match(text, /gpt-5/)
      assert.match(text, /claude-sonnet-4-5/)
      assert.ok(host.querySelector('.sw-panel-channels') === null)

      const refBtn = host.querySelector<HTMLButtonElement>('.sw-panel-post-ref')!
      assert.equal(refBtn.textContent, '#1')
      await actClick(refBtn)
      const peek = host.querySelector<HTMLElement>('.sw-peek-popover')
      assert.ok(peek !== null)
      assert.match(peek.textContent ?? '', /#1/)

      await actClick(peek.querySelector<HTMLButtonElement>('.sw-peek-locate-btn')!)
      assert.ok(host.querySelector('.sw-peek-popover') === null)
      assert.equal(host.querySelector('.sw-panel-post-highlighted')?.getAttribute('data-post-seq'), '1')
      const jumpBackBtn = host.querySelector<HTMLButtonElement>('.sw-panel-jump-back-btn')!
      assert.match(jumpBackBtn.textContent ?? '', /返回 #2/)

      await actClick(jumpBackBtn)
      assert.equal(host.querySelector('.sw-panel-post-highlighted')?.getAttribute('data-post-seq'), '2')
      assert.ok(host.querySelector('.sw-panel-jump-back') === null)
      assert.ok(host.querySelector('.sw-panel-member-abort') === null)

      await actClick(host.querySelector<HTMLButtonElement>('.sw-panel-close-btn')!)
      const confirmBtn = document.body.querySelector<HTMLButtonElement>('.sw-close-dialog-confirm')!
      assert.ok(confirmBtn !== null)
      await actClick(confirmBtn)
      assert.deepEqual(
        coordSpy.actionCalls.find((c) => c.actionId === 'close_group')?.input,
        { groupId: 'grp-live', keepWorktree: true, abortRunning: true },
      )
    })

    await h.withMount(
      h.makeSpyCtx({ conversationId: 51, locale: 'zh-CN' }),
      e(h.components.SwarmWorkbenchPanel, { conversation: workerConv() }),
      ({ host }) => {
        assert.ok(host.querySelector('.sw-panel-member-abort') === null)
        assert.ok(host.querySelector('.sw-panel-close-btn') === null)
      },
    )
  })

  test('SwarmWorkbenchPanel：正文内联 #seq 速览、浮卡内多层引用前进/后退、早期截断帖按需 board_read 与缺帖如实提示', async () => {
    const T0 = 1_700_000_000_000
    const longEarlyBody = Array.from({ length: 12 }, (_, i) => `Early constraint line ${i + 1}`).join('\n')
    stubLiveBoard(
      boardViewFixture({
        group: makeBoardGroup({ headSeq: 20, createdAt: T0, updatedAt: T0 + 20_000 }),
        posts: [
          makeBoardPost(12, { refs: [2, 999], body: 'Implemented per #2 and bogus #999.', createdAt: T0 + 12_000 }),
          makeBoardPost(
            20,
            {
              from: 'verifier',
              to: ['author'],
              kind: 'review',
              refs: [12],
              body: 'Checked #12 thoroughly; inline `#77` stays code.',
              createdAt: T0 + 20_000,
            },
          ),
        ],
      }),
    )

    let boardReadAttempts = 0
    const boardReadInputs: unknown[] = []
    let failNextRead = true
    const spy = h.makeSpyCtx({
      conversationId: 50,
      locale: 'zh-CN',
      callAction: async (actionId, input) => {
        if (actionId !== 'board_read') return {}
        boardReadAttempts += 1
        boardReadInputs.push(input)
        if (failNextRead) {
          failNextRead = false
          throw new Error('temporary read failure')
        }
        return {
          posts: [
            makeBoardPost(2, {
              from: 'coordinator',
              to: ['all'],
              resolvedTargets: ['author', 'verifier'],
              kind: 'brief',
              body: longEarlyBody,
              createdAt: T0 + 2000,
            }),
          ],
        }
      },
    })

    await h.withMount(spy, e(h.components.SwarmWorkbenchPanel, { conversation: coordConv() }), async ({ host }) => {
      const inlineLink = host.querySelector<HTMLAnchorElement>('.sw-panel-post[data-post-seq="20"] a[href="#swarm-post-12"]')
      assert.ok(inlineLink !== null)
      assert.ok(host.querySelector('a[href="#swarm-post-77"]') === null)
      await actClick(inlineLink)

      let peek = host.querySelector<HTMLElement>('.sw-peek-popover')!
      assert.match(peek.textContent ?? '', /Implemented per #2/)
      assert.equal(boardReadAttempts, 0)

      await actClick(peek.querySelector<HTMLAnchorElement>('a[href="#swarm-post-2"]')!)
      await flushMacrotask(0)
      peek = host.querySelector<HTMLElement>('.sw-peek-popover')!
      assert.equal(boardReadAttempts, 1)
      assert.deepEqual(boardReadInputs[0], { groupId: 'grp-live', seqs: [2] })
      assert.match(peek.textContent ?? '', /temporary read failure/)
      await actClick(buttonByText(peek, '重试')!)
      await flushMacrotask(0)

      peek = host.querySelector<HTMLElement>('.sw-peek-popover')!
      assert.equal(boardReadAttempts, 2)
      assert.match(peek.textContent ?? '', /Early constraint line 12/)
      assert.ok(peek.querySelector('.sw-panel-post-toggle') === null)

      const backBtn = peek.querySelector<HTMLButtonElement>('.sw-peek-back-btn')!
      assert.match(backBtn.textContent ?? '', /#12/)
      await actClick(backBtn)
      peek = host.querySelector<HTMLElement>('.sw-peek-popover')!
      assert.match(peek.textContent ?? '', /Implemented per #2/)

      await actClick(peek.querySelector<HTMLAnchorElement>('a[href="#swarm-post-999"]')!)
      assert.match(host.querySelector('.sw-peek-popover')?.textContent ?? '', /未找到记录 #999/)
    })

    const emptyGroup = makeBoardGroup({
      id: 'grp-empty',
      title: '新建待派工编组',
      objective: undefined,
      activeWorkerCount: 0,
      headSeq: 0,
      createdAt: T0,
      updatedAt: T0,
    })
    stubLiveBoard(
      boardViewFixture({
        group: emptyGroup,
        headline: { text: 'Group ready — dispatch peer roles to start collaboration', tone: 'info', kind: 'normal' },
        members: [],
        posts: [],
        activeWorkingMembers: [],
      }),
      { workers: [], groups: [emptyGroup] },
    )
    await h.withMount(
      h.makeSpyCtx({ conversationId: 50, locale: 'zh-CN' }),
      e(h.components.SwarmWorkbenchPanel, { conversation: coordConv() }),
      ({ host }) => {
        assert.match(host.textContent ?? '', /尚未派工成员。/)
        assert.match(host.textContent ?? '', /编组已就绪/)
      },
    )

    const stubPost = (seq: number, body = `Post #${seq}`) =>
      makeBoardPost(seq, { groupId: 'grp-long', refs: seq === 30 ? [12] : [], body, createdAt: T0 + seq * 1000 })
    const longGroup = makeBoardGroup({
      id: 'grp-long',
      title: '长协同组',
      headSeq: 30,
      createdAt: T0,
      updatedAt: T0 + 30_000,
    })
    stubLiveBoard(
      boardViewFixture({
        group: longGroup,
        posts: Array.from(
          { length: 10 },
          (_, i) => stubPost(21 + i, i === 9 ? 'Final check citing #12.' : `Recent #${21 + i}`),
        ),
      }),
      { workers: [], groups: [longGroup] },
    )
    const longReadCalls: unknown[] = []
    const longSpy = h.makeSpyCtx({
      conversationId: 50,
      locale: 'zh-CN',
      callAction: async (actionId, input) => {
        if (actionId !== 'board_read') return {}
        longReadCalls.push(input)
        const inp = input as { seqs?: number[]; sinceSeq?: number; limit?: number }
        if (Array.isArray(inp.seqs)) return { posts: inp.seqs.map((s) => stubPost(s, `Early exact post #${s}`)) }
        if (typeof inp.sinceSeq === 'number') {
          return { posts: Array.from({ length: inp.limit ?? 15 }, (_, i) => stubPost(inp.sinceSeq! + 1 + i)) }
        }
        return { posts: Array.from({ length: 15 }, (_, i) => stubPost(16 + i)) }
      },
    })
    await h.withMount(longSpy, e(h.components.SwarmWorkbenchPanel, { conversation: coordConv() }), async ({ host }) => {
      assert.equal(
        host.querySelector('.sw-panel-post[data-post-seq="30"] .sw-panel-post-seq')?.getAttribute('title'),
        null,
      )
      await actClick(host.querySelector<HTMLAnchorElement>('.sw-panel-post[data-post-seq="30"] a[href="#swarm-post-12"]')!)
      await flushMacrotask(0)
      assert.deepEqual(longReadCalls[0], { groupId: 'grp-long', seqs: [12] })
      await actClick(host.querySelector<HTMLButtonElement>('.sw-peek-locate-btn')!)
      await flushMacrotask(0)
      assert.ok(host.querySelector('.sw-panel-post-highlighted[data-post-seq="12"]') !== null)

      const loadEarlierBtn = host.querySelector<HTMLButtonElement>('.sw-panel-load-earlier')!
      assert.ok(loadEarlierBtn !== null)
      await actClick(loadEarlierBtn)
      await flushMacrotask(0)
      assert.deepEqual(longReadCalls.at(-1), { groupId: 'grp-long', sinceSeq: 0, limit: 15 })
      assert.ok(host.querySelector('.sw-panel-load-earlier') === null)
      assert.ok(host.querySelector('.sw-panel-post[data-post-seq="1"]') !== null)
    })
  })

  test('SwarmActiveTray & SwarmWorkbenchPanel 时间观测 DOM 渲染：共享时钟、阻塞 warn、首轮去重、多轮累计、黑板偏移与结单冻结', async () => {
    const T0 = 1_700_000_000_000
    const NOW = T0 + 185_000
    stubLiveBoard(
      boardViewFixture({
        group: makeBoardGroup({
          title: '耗时协同组',
          objective: '验证实时与结单耗时渲染',
          activeWorkerCount: 4,
          headSeq: 3,
          createdAt: T0,
          updatedAt: T0 + 120_000,
        }),
        members: [
          makeBoardMember(
            'blocker-w',
            61,
            {
              createdAt: T0 + 1000,
              liveState: 'blocked',
              runDurationMs: 60_000,
              runStartedAt: NOW - 30_000,
              pendingAskSince: NOW - 25_000,
              turnCount: 1,
            },
          ),
          makeBoardMember(
            'first-turn',
            62,
            { createdAt: T0 + 2000, liveState: 'working', runDurationMs: 0, runStartedAt: NOW - 12_000, turnCount: 0 },
          ),
          makeBoardMember(
            'multi-turn',
            63,
            {
              createdAt: T0 + 3000,
              liveState: 'working',
              runDurationMs: 45_000,
              runStartedAt: NOW - 12_000,
              turnCount: 2,
            },
          ),
          makeBoardMember(
            'done-w',
            64,
            {
              profileId: 'reviewer',
              access: 'readonly',
              readCursorSeq: 2,
              lastPostSeq: 2,
              createdAt: T0 + 4000,
              liveState: 'done',
              runDurationMs: 42_500,
              turnCount: 2,
            },
          ),
          makeBoardMember(
            'idle-zero',
            65,
            {
              profileId: 'reviewer',
              access: 'readonly',
              createdAt: T0 + 5000,
              liveState: 'idle',
              runDurationMs: 0,
              turnCount: 0,
            },
          ),
        ],
        posts: [
          makeBoardPost(
            1,
            { from: 'coordinator', to: ['blocker-w'], kind: 'brief', body: 'Initial task', createdAt: T0 + 15_000 },
          ),
          makeBoardPost(
            2,
            {
              from: 'done-w',
              to: ['coordinator'],
              kind: 'done',
              refs: [1],
              body: 'Completed check',
              createdAt: T0 + 3_735_000,
            },
          ),
        ],
        activeWorkingMembers: ['blocker-w', 'first-turn', 'multi-turn'],
      }),
    )

    const traySpy = h.makeSpyCtx({ conversationId: 50, locale: 'zh-CN' })
    await h.withMount(
      traySpy,
      e(h.components.SwarmActiveTray, { conversation: coordConv() }),
      async ({ host }) => {
        const toggleBtn = host.querySelector<HTMLButtonElement>('.sw-tray-bar-toggle')!
        assert.equal(toggleBtn.querySelector('.sw-tray-elapsed')?.textContent, '3m05s')
        assert.match(toggleBtn.getAttribute('title') ?? '', /端到端总耗时：3m05s/)
        await actClick(toggleBtn)
        const timings = [...host.querySelectorAll<HTMLElement>('.sw-tray-row-elapsed')]
        assert.equal(timings.length, 3)
        assert.equal(timings[0]!.textContent, '等待审批 25s')
        assert.equal(timings[0]!.classList.contains('sw-tray-row-elapsed-warn'), true)
        assert.equal(timings[1]!.textContent, '12s')
        assert.equal(timings[1]!.classList.contains('sw-tray-row-elapsed-warn'), false)
        assert.equal(timings[2]!.textContent, '12s')
        await actClick(host.querySelector<HTMLButtonElement>('.sw-tray-row-main')!)
        assert.deepEqual(traySpy.drawerCalls, [61])
      },
      DEFAULT_SWARM_CONVERSATIONS,
      { serverNowMs: NOW },
    )

    await h.withMount(
      h.makeSpyCtx({ conversationId: 50, locale: 'zh-CN' }),
      e(h.components.SwarmWorkbenchPanel, { conversation: coordConv() }),
      ({ host }) => {
        assert.equal(host.querySelector('.sw-panel-elapsed')?.textContent, '3m05s')
        const elapsedByName = new Map(
          [...host.querySelectorAll<HTMLElement>('.sw-panel-member-item')].map((item) => [
            item.querySelector('.helmx-exec-card-title')?.textContent ?? '',
            item.querySelector<HTMLElement>('.sw-panel-member-elapsed'),
          ]),
        )
        assert.equal(elapsedByName.get('@blocker-w')?.textContent, '等待审批 25s')
        assert.equal(elapsedByName.get('@blocker-w')?.classList.contains('sw-panel-member-elapsed-warn'), true)
        assert.equal(elapsedByName.get('@first-turn')?.textContent, '12s')
        assert.equal(elapsedByName.get('@multi-turn')?.textContent, '12s')
        assert.equal(elapsedByName.get('@done-w')?.textContent, '42.5s')
        assert.equal(elapsedByName.get('@idle-zero'), null)
        assert.equal(host.querySelectorAll('progress, [role="progressbar"]').length, 0)

        const post1 = host.querySelector<HTMLElement>('.sw-panel-post[data-post-seq="1"]')!
        const time1 = post1.querySelector<HTMLElement>('.sw-panel-post-time')
        assert.equal(time1?.textContent, '+00:15')
        assert.match(time1?.getAttribute('aria-label') ?? '', /^\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
        assert.equal(
          host.querySelector('.sw-panel-post[data-post-seq="2"] .sw-panel-post-time')?.textContent,
          '+1:02:15',
        )
        assert.equal(post1.querySelector('.sw-panel-post-seq')?.getAttribute('title'), null)
      },
      DEFAULT_SWARM_CONVERSATIONS,
      { serverNowMs: NOW },
    )

    const closedGroup = makeBoardGroup({
      id: 'grp-closed',
      title: '已结单耗时组',
      status: 'closed',
      activeWorkerCount: 0,
      headSeq: 1,
      createdAt: T0,
      updatedAt: T0 + 125_000,
      closedAt: T0 + 125_000,
    })
    const closedBoard = boardViewFixture({
      group: closedGroup,
      members: [
        makeBoardMember('author', 901, {
          lifecycle: 'archived',
          archivedAt: T0 + 120_000,
          createdAt: T0 + 1000,
          liveState: 'missing',
          runDurationMs: 65_000,
          turnCount: 3,
        }),
      ],
      posts: [makeBoardPost(
        1,
        { groupId: 'grp-closed', to: ['coordinator'], kind: 'done', body: 'Archived result', createdAt: T0 + 120_000 },
      )],
      activeWorkingMembers: [],
    })
    h.setStubState({
      docs: { index: { workers: [], groups: [closedGroup] }, 'board-badges': { byConversation: {} } },
      sessionDocs: {},
    })
    const closedConv = coordConv('主控（已结单）', ['swarm-coordinator-archived'])
    await h.withMount(
      h.makeSpyCtx({
        conversationId: 50,
        locale: 'zh-CN',
        callAction: async (id) => (id === 'board_status' ? closedBoard : {}),
      }),
      e(h.components.SwarmWorkbenchPanel, { conversation: closedConv }),
      ({ host }) => {
        assert.equal(host.querySelector('.sw-panel-elapsed')?.textContent, '2m5s')
        assert.equal(host.querySelector('.sw-panel-member-elapsed')?.textContent, '1m5s')
        assert.equal(host.querySelector('.sw-panel-post-time')?.textContent, '+02:00')
      },
      [closedConv],
    )
  })

  test('SwarmWorkbenchPanel：接收 openWorkbench params.postSeq 时自动高亮对应黑板帖并在超出折叠尾窗时展开历史', async () => {
    stubLiveBoard(
      boardViewFixture({
        group: makeBoardGroup({ objective: '验证 postSeq 深链定位', headSeq: 8, createdAt: 1000, updatedAt: 9000 }),
        posts: Array.from({ length: 8 }, (_, idx) =>
          makeBoardPost(idx + 1, {
            from: idx === 0 ? 'coordinator' : 'author',
            kind: idx === 0 ? 'brief' : 'comment',
            body: `Post body #${idx + 1}`,
          }),
        ),
      }),
    )
    await h.withMount(
      h.makeSpyCtx({ conversationId: 50 }),
      e(h.components.SwarmWorkbenchPanel, { conversation: coordConv(), params: { groupId: 'grp-live', postSeq: 2 } }),
      ({ host }) => {
        const targetPost = host.querySelector<HTMLElement>('.sw-panel-post[data-post-seq="2"]')
        assert.ok(targetPost !== null && targetPost.classList.contains('sw-panel-post-highlighted'))
        const otherPost = host.querySelector<HTMLElement>('.sw-panel-post[data-post-seq="8"]')
        assert.ok(otherPost !== null && !otherPost.classList.contains('sw-panel-post-highlighted'))
      },
    )
  })

  test('SwarmWorkbenchPanel：close_group 返回 uncleanedWorktrees 时关闭弹窗并触发 warning 通知', async () => {
    stubLiveBoard(
      boardViewFixture({
        group: makeBoardGroup({ objective: '验证非 Linux 结单提示', activeWorkerCount: 1, headSeq: 1, createdAt: 1000 }),
        activeWorkingMembers: [],
        posts: [makeBoardPost(
          1,
          { from: 'coordinator', to: ['author'], kind: 'brief', body: 'Work in worktree.', createdAt: 1000 },
        )],
      }),
    )
    const spy = h.makeSpyCtx({
      conversationId: 50,
      locale: 'zh-CN',
      callAction: async (actionId, input, options) => {
        spy.actionCalls.push({ actionId, input, ...(options !== undefined ? { options } : {}) })
        return actionId === 'close_group'
          ? {
              closed: true,
              groupId: 'grp-live',
              retainedWorktrees: [],
              uncleanedWorktrees: [
                {
                  memberName: 'author',
                  nodeId: 'local',
                  worktreeId: 'local:D:\\wt\\a',
                  branch: 'helmx/spawn-1',
                  path: 'D:\\wt\\a',
                  reason: 'usage_unverifiable',
                },
              ],
            }
          : {}
      },
    })
    await h.withMount(spy, e(h.components.SwarmWorkbenchPanel, { conversation: coordConv() }), async ({ host }) => {
      await actClick(host.querySelector<HTMLButtonElement>('.sw-panel-close-btn')!)
      await actClick(document.body.querySelector<HTMLButtonElement>('.sw-close-dialog-confirm')!)
      assert.ok(document.body.querySelector('.sw-close-dialog-confirm') === null)
      assert.equal(spy.notifyCalls.length, 1)
      assert.equal(spy.notifyCalls[0]!.tone, 'warning')
      assert.match(spy.notifyCalls[0]!.message, /--allow-unverified-usage/)
    })
  })

  test('SwarmWorkbenchPanel 与 SwarmPostPeekPopover 向 MarkdownView 传入发帖者 conversationId（worker 传成员会话、coordinator 传主控会话）并保留 #seq 预览', async () => {
    const board = boardViewFixture()
    const posts = board['posts'] as Array<Record<string, unknown>>
    posts[0]!['body'] = 'Coordinator brief referencing #2 and [file](/repo/README.md).'
    posts[1]!['body'] = 'Worker finding at [conversations.ts:137](/repo-wt/author/conversations.ts:137), see #1.'
    stubLiveBoard(board)

    await h.withMount(
      h.makeSpyCtx({ conversationId: 50 }),
      e(h.components.SwarmWorkbenchPanel, { conversation: coordConv() }),
      async ({ host }) => {
        const seq1Body = host.querySelector<HTMLElement>('.sw-panel-post[data-post-seq="1"] .sw-panel-post-text')!
        const seq2Body = host.querySelector<HTMLElement>('.sw-panel-post[data-post-seq="2"] .sw-panel-post-text')!
        assert.equal(seq1Body.getAttribute('data-md-conv-id'), '50')
        assert.equal(seq2Body.getAttribute('data-md-conv-id'), '51')

        await actClick(seq2Body.querySelector<HTMLAnchorElement>('a[href="#swarm-post-1"]')!)
        assert.equal(host.querySelector('.sw-peek-popover .sw-panel-post-text')?.getAttribute('data-md-conv-id'), '50')
      },
    )
  })

  test('SwarmWorkbenchPanel：成员缺省 board.model 时回退 conversation.model，空白模型不渲染空徽章', async () => {
    const members = (boardViewFixture()['members'] as Array<Record<string, unknown>>).map(({ model: _m, ...rest }) => rest)
    stubLiveBoard(boardViewFixture({ members }))

    await h.withMount(
      h.makeSpyCtx({ conversationId: 50, locale: 'zh-CN' }),
      e(h.components.SwarmWorkbenchPanel, { conversation: coordConv() }),
      ({ host }) => {
        const rows = [...host.querySelectorAll('.sw-panel-member-item')]
        assert.equal(rows.length, 2)
        assert.ok(rows[0]!.querySelector('.helmx-model-badge') === null)
        const authorBadge = rows[1]!.querySelector('.helmx-model-badge')!
        assert.equal(authorBadge.textContent, 'gemini-2.5-pro·high')
        assert.equal(authorBadge.getAttribute('title'), 'google/gemini-2.5-pro · thinking: high')
      },
      [
        coordConv('主控协同任务'),
        workerConv(51, 'author 工作区'),
        convSummary(52, 'verifier 审阅', { tags: ['swarm-worker'], model: '   ' }),
      ].map((c) =>
        c.id === 51 ? { ...c, status: 'working' as const, model: 'google/gemini-2.5-pro', thinkingLevel: 'high' } : c,
      ),
    )
  })

  test('SwarmWorkbenchPanel：主控多组切换、同名时间消歧、闭组切组清旧态与历史组 board_read/peek 不串组', async () => {
    const T0 = 1_700_000_000_000
    const liveBoard = boardViewFixture({
      group: makeBoardGroup({
        title: '重复标题任务',
        objective: '当前活跃编组',
        headSeq: 2,
        createdAt: T0 + 120_000,
        updatedAt: T0 + 125_000,
      }),
    })
    const oldPosts = Array.from({ length: 8 }, (_, idx) =>
      makeBoardPost(idx + 1, {
        groupId: 'grp-old-1',
        from: idx === 0 ? 'coordinator' : 'author',
        to: ['coordinator'],
        kind: idx === 0 ? 'brief' : 'done',
        refs: idx === 7 ? [1] : [],
        body: idx === 0 ? 'Historical post #1 body' : `Historical post #${idx + 1}`,
        createdAt: T0 + idx * 1000,
      }),
    )
    const oldBoard1 = boardViewFixture({
      group: makeBoardGroup({
        id: 'grp-old-1',
        title: '重复标题任务',
        objective: '历史组一号目标',
        status: 'closed',
        activeWorkerCount: 0,
        headSeq: 8,
        createdAt: T0,
        updatedAt: T0 + 10_000,
        closedAt: T0 + 10_000,
      }),
      headline: { text: 'Swarm group closed', tone: 'ok', kind: 'closed' },
      members: [makeBoardMember(
        'author',
        801,
        { lifecycle: 'archived', readCursorSeq: 8, createdAt: T0, liveState: 'missing' },
      )],
      posts: oldPosts.slice(-4),
      activeWorkingMembers: [],
    })
    const oldBoard2 = boardViewFixture({
      group: makeBoardGroup({
        id: 'grp-old-2',
        title: '更早历史组二号',
        objective: '历史组二号目标',
        status: 'closed',
        activeWorkerCount: 0,
        headSeq: 1,
        createdAt: T0 - 60_000,
        updatedAt: T0 - 50_000,
        closedAt: T0 - 50_000,
      }),
      headline: { text: 'Swarm group closed', tone: 'ok', kind: 'closed' },
      members: [],
      posts: [makeBoardPost(
        1,
        {
          groupId: 'grp-old-2',
          from: 'coordinator',
          to: ['all'],
          resolvedTargets: [],
          wake: false,
          kind: 'comment',
          body: 'Group 2 sole record',
          createdAt: T0 - 55_000,
        },
      )],
      activeWorkingMembers: [],
    })
    stubLiveBoard(liveBoard, {
      workers: coordinatorIndexFixture()['workers'],
      groups: [liveBoard['group'], oldBoard1['group'], oldBoard2['group']],
    })

    const gateStatus2 = deferred<unknown>()
    const recordedCalls: Array<{ actionId: string; input: unknown }> = []
    const spy = h.makeSpyCtx({
      conversationId: 50,
      locale: 'zh-CN',
      callAction: async (actionId, input) => {
        recordedCalls.push({ actionId, input })
        const inp = input as { groupId?: string; seqs?: number[] }
        if (actionId === 'board_status') {
          if (inp.groupId === 'grp-old-1') return oldBoard1
          if (inp.groupId === 'grp-old-2') return gateStatus2.promise
        }
        if (actionId === 'board_read' && inp.groupId === 'grp-old-1') {
          return {
            groupId: 'grp-old-1',
            headSeq: 8,
            posts: Array.isArray(inp.seqs) ? oldPosts.filter((p) => inp.seqs!.includes(p['seq'] as number)) : oldPosts,
          }
        }
        return {}
      },
    })

    await h.withMount(spy, e(h.components.SwarmWorkbenchPanel, { conversation: coordConv() }), async ({ host }) => {
      assert.equal(recordedCalls.length, 0)
      const options = await selectSwarmGroupOption(
        host,
        (el) => Boolean(el.textContent?.includes('重复标题任务') && el.textContent?.includes('已结单')),
        true,
      )
      assert.equal(options.length, 3)
      const texts = options.map((el) => el.textContent ?? '')
      assert.ok(texts[0]!.includes('·') && texts[1]!.includes('·'))
      assert.ok(!texts[2]!.includes('· '))

      assert.match(host.textContent ?? '', /历史组一号目标/)
      assert.ok(host.querySelector('.sw-panel-close-btn') === null)
      assert.ok(host.querySelector('.sw-panel-member-abort') === null)

      await actClick(host.querySelector<HTMLButtonElement>('.sw-panel-post[data-post-seq="8"] .sw-panel-post-ref')!)
      await flushMacrotask(0)
      assert.deepEqual(
        recordedCalls.filter((c) => c.actionId === 'board_read').map((c) => c.input),
        [{ groupId: 'grp-old-1', seqs: [1] }],
      )

      await actClick(host.querySelector<HTMLButtonElement>('.sw-panel-history-toggle')!)
      await flushMacrotask(0)
      assert.deepEqual(recordedCalls.at(-1), { actionId: 'board_read', input: { groupId: 'grp-old-1', limit: 200 } })

      await selectSwarmGroupOption(host, (el) => Boolean(el.textContent?.includes('更早历史组二号')))
      assert.ok(!(host.textContent ?? '').includes('历史组一号目标'))
      assert.ok(host.querySelector('.sw-panel-switcher') !== null)

      await act(async () => { gateStatus2.resolve(oldBoard2) })
      await flushMacrotask(0)
      assert.match(host.textContent ?? '', /历史组二号目标/)

      const callsBeforeBack = recordedCalls.length
      await selectSwarmGroupOption(host, (el) => Boolean(el.textContent?.includes('进行中')))
      assert.match(host.textContent ?? '', /当前活跃编组/)
      assert.equal(recordedCalls.length, callsBeforeBack)
    })
  })

  test('SwarmWorkbenchPanel：消费 params.groupId 跨组延迟聚焦 postSeq、无 postSeq 切组、手动切组取消待聚焦与 404 可切回恢复', async () => {
    const liveBoard = boardViewFixture({
      group: makeBoardGroup({ title: '活跃组', objective: '活跃组目标', activeWorkerCount: 1, headSeq: 2, createdAt: 2000 }),
    })
    const oldPosts = Array.from({ length: 8 }, (_, idx) =>
      makeBoardPost(
        idx + 1,
        {
          groupId: 'grp-old',
          to: ['coordinator'],
          kind: 'comment',
          body: `Old group post #${idx + 1}`,
          createdAt: 1000 + idx * 100,
        },
      ),
    )
    const oldBoard = boardViewFixture({
      group: makeBoardGroup({
        id: 'grp-old',
        title: '历史组',
        objective: '历史组目标',
        status: 'closed',
        activeWorkerCount: 0,
        headSeq: 8,
        createdAt: 1000,
        updatedAt: 1900,
        closedAt: 1900,
      }),
      headline: { text: 'Swarm group closed', tone: 'ok', kind: 'closed' },
      members: [],
      posts: oldPosts,
      activeWorkingMembers: [],
    })
    stubLiveBoard(liveBoard, { workers: [], groups: [liveBoard['group'], oldBoard['group']] })

    let resolveOldStatus: ((v: unknown) => void) | undefined
    const spy = h.makeSpyCtx({
      conversationId: 50,
      callAction: async (actionId, input) => {
        const inp = input as { groupId?: string }
        if (actionId === 'board_status') {
          if (inp.groupId === 'grp-old') return await new Promise((r) => { resolveOldStatus = r })
          if (inp.groupId === 'grp-missing') throw new Error('group grp-missing not found (404)')
        }
        if (actionId === 'board_read' && inp.groupId === 'grp-old') return {
          groupId: 'grp-old',
          headSeq: 8,
          posts: oldPosts,
        }
        return {}
      },
    })

    let setPanelParams!: (next?: Record<string, unknown>) => void
    function HarnessHost() {
      const [params, setParams] = React.useState<Record<string, unknown> | undefined>(undefined)
      React.useLayoutEffect(() => { setPanelParams = setParams }, [])
      return e(
        h.components.SwarmWorkbenchPanel,
        { conversation: coordConv(), ...(params !== undefined ? { params } : {}) },
      )
    }

    await h.withMount(spy, e(HarnessHost), async ({ host }) => {
      assert.match(host.textContent ?? '', /活跃组目标/)

      await act(async () => { setPanelParams({ groupId: 'grp-old', postSeq: 2 }) })
      assert.ok(host.querySelector('.sw-panel-post[data-post-seq="2"]') === null)
      await act(async () => { resolveOldStatus?.(oldBoard) })
      await flushMacrotask(0)
      const oldPost2 = host.querySelector<HTMLElement>('.sw-panel-post[data-post-seq="2"]')
      assert.ok(oldPost2 !== null && oldPost2.classList.contains('sw-panel-post-highlighted'))

      await act(async () => { setPanelParams({ groupId: 'grp-live' }) })
      assert.match(host.textContent ?? '', /活跃组目标/)
      assert.ok(host.querySelector('.sw-panel-post-highlighted') === null)

      await act(async () => { setPanelParams({ groupId: 'grp-old', postSeq: 2 }) })
      await selectSwarmGroupOption(host, (el) => Boolean(el.textContent?.includes('Active')))
      await selectSwarmGroupOption(host, (el) => Boolean(el.textContent?.includes('历史组')))
      await act(async () => { resolveOldStatus?.(oldBoard) })
      await flushMacrotask(0)
      assert.ok(host.querySelector('.sw-panel-post-highlighted') === null)

      await act(async () => { setPanelParams({ groupId: 'grp-missing' }) })
      await flushMacrotask(0)
      assert.match(host.textContent ?? '', /404/)
      await selectSwarmGroupOption(host, (el) => Boolean(el.textContent?.includes('Active')))
      assert.match(host.textContent ?? '', /活跃组目标/)
    })
  })

  test('SwarmWorkbenchPanel：全局结单组达 50 上限时按需调 list_groups 补全被挤出历史组，归档 Worker 不触发 list_groups', async () => {
    const fiftyClosed = Array.from({ length: 50 }, (_, idx) =>
      makeBoardGroup({
        id: `grp-other-${idx + 1}`,
        title: `Other ${idx + 1}`,
        coordinatorConversationId: 1000 + idx,
        status: 'closed',
        activeWorkerCount: 0,
        headSeq: 1,
        createdAt: 10_000 + idx,
        updatedAt: 10_000 + idx,
        closedAt: 10_000 + idx,
      }),
    )
    const liveGroup = makeBoardGroup({
      title: '当前组',
      activeWorkerCount: 1,
      headSeq: 1,
      createdAt: 20_000,
      updatedAt: 20_000,
    })
    const evictedBoard = boardViewFixture({
      group: makeBoardGroup({
        id: 'grp-evicted',
        title: '被挤出全局索引的历史组',
        objective: '验证 list_groups 兜底回看',
        status: 'closed',
        activeWorkerCount: 0,
        headSeq: 1,
        createdAt: 1000,
        updatedAt: 1500,
        closedAt: 1500,
      }),
      headline: { text: 'Swarm group closed', tone: 'ok', kind: 'closed' },
      members: [],
      posts: [],
      activeWorkingMembers: [],
    })
    stubLiveBoard(boardViewFixture({ group: liveGroup }), { workers: [], groups: [liveGroup, ...fiftyClosed] })

    const coordCalls: Array<{ actionId: string; input: unknown }> = []
    const coordSpy = h.makeSpyCtx({
      conversationId: 50,
      callAction: async (actionId, input) => {
        coordCalls.push({ actionId, input })
        if (actionId === 'list_groups') {
          return {
            groups: [
              {
                groupId: 'grp-live',
                title: '当前组',
                status: 'active',
                coordinatorConversationId: 50,
                headSeq: 1,
                memberCount: 1,
                activeMemberCount: 1,
                activeWorkingMembers: [],
                retainedWorktreeCount: 0,
                createdAt: 20_000,
              },
              {
                groupId: 'grp-evicted',
                title: '被挤出全局索引的历史组',
                status: 'closed',
                coordinatorConversationId: 50,
                headSeq: 1,
                memberCount: 0,
                activeMemberCount: 0,
                activeWorkingMembers: [],
                retainedWorktreeCount: 0,
                createdAt: 1000,
                closedAt: 1500,
              },
            ],
          }
        }
        return actionId === 'board_status' && (input as { groupId?: string }).groupId === 'grp-evicted' ? evictedBoard : {}
      },
    })

    await h.withMount(coordSpy, e(
      h.components.SwarmWorkbenchPanel,
      { conversation: coordConv() },
    ), async ({ host }) => {
      await flushMacrotask(0)
      assert.deepEqual(coordCalls, [{ actionId: 'list_groups', input: { coordinatorConversationId: 50 } }])
      await selectSwarmGroupOption(host, (el) => Boolean(el.textContent?.includes('被挤出全局索引的历史组')), true)
      assert.match(host.textContent ?? '', /验证 list_groups 兜底回看/)
    })

    const workerCalls: Array<{ actionId: string; input: unknown }> = []
    await h.withMount(
      h.makeSpyCtx({
        conversationId: 88,
        callAction: async (actionId, input) => {
          workerCalls.push({ actionId, input })
          return actionId === 'board_status' ? evictedBoard : {}
        },
      }),
      e(h.components.SwarmWorkbenchPanel, { conversation: workerConv(88, '归档成员', ['swarm-worker-archived']) }),
      async () => {
        await flushMacrotask(0)
        assert.equal(workerCalls.some((c) => c.actionId === 'list_groups'), false)
      },
    )
  })
})
