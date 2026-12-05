/**
 * builtin:swarm 插件 client 组件 DOM 测试（SwarmToolView / SwarmActiveTray / SwarmBoardReportCard / SwarmBoardWakeupCard）：
 * - 纯模型与 UI 注册测试已拆至 swarm-client-model.test.ts；
 * - SwarmWorkbenchPanel / PeekPopover / 时间观测 DOM 测试已拆至 swarm-client-panel-interactions.test.tsx。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import * as React from 'react'
import { act } from 'react'
import type { ToolViewProps } from '@helmx/protocol'
import { buildToolViewProps, type ToolTrace } from '../src/conversation/timeline-model.js'
import { ensureHappyDom } from './helpers/dom-harness.js'
import {
  DEFAULT_SWARM_CONVERSATIONS,
  boardViewFixture,
  convSummary,
  coordinatorIndexFixture,
  createSwarmDomHarness,
  toolViewProps,
  type SwarmDomHarness,
} from './helpers/swarm-client-harness.js'

ensureHappyDom()

const e = React.createElement
let h: SwarmDomHarness

describe('swarm-client-interactions', () => {
  before(async () => {
    h = await createSwarmDomHarness()
  }, { timeout: 60_000 })

  after(() => {
    h?.dispose()
  }, { timeout: 60_000 })

  test('client 入口模块导出契约：除 __helmxClientCss 外全部为 PascalCase 组件函数', { timeout: 60_000 }, () => {
    for (const [exportName, value] of Object.entries(h.rawModule)) {
      if (exportName === '__helmxClientCss') continue
      assert.match(exportName, /^[A-Z]/, `client 入口导出必须为 PascalCase 组件：${exportName}`)
      assert.equal(typeof value, 'function', `导出 ${exportName} 必须为组件函数`)
    }
  })

  test('SwarmToolView：dispatch 完成态点击打开成员会话抽屉，黑板发布行打开工作台面板，有目标行右侧 external-link，无目标行不可点', { timeout: 60_000 }, async () => {
    const spy = h.makeSpyCtx({ conversationId: 50 })

    const dispatchMount = await h.mount(
      spy,
      e(h.components.SwarmToolView, toolViewProps({
        toolName: 'swarm_dispatch_worker',
        input: { name: 'author', prompt: 'Implement token refresh in isolated worktree and post handoff when done' },
        result: 'Dispatched @author (#51) in group grp-live, brief=#1.',
        presentationMeta: { workerConversationId: 51, groupId: 'grp-live', memberName: 'author', seq: 1 },
        durationMs: 4200,
      })),
    )
    try {
      const text = dispatchMount.host.textContent ?? ''
      assert.match(text, /Dispatch member/, '自然语言工具名')
      assert.match(text, /@author/, '成员名摘要')
      assert.match(text, /#1/, 'presentationMeta.seq 徽标')
      assert.match(text, /Implement token refresh/, '派工任务摘要')
      const dispatchBody = dispatchMount.host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')
      assert.equal(dispatchBody !== null, true, '有跳转目标的行为真实按钮')
      assert.equal(dispatchBody!.closest('.helmx-timeline-row')!.hasAttribute('data-error'), false, '成功行不挂错误态')
      const dispatchLink = dispatchMount.host.querySelector('.helmx-timeline-row-link')
      assert.ok(dispatchLink?.classList.contains('lucide-external-link') === true, '成员目标行右侧为 external-link 跳转提示')
      const nameParts = (dispatchBody!.getAttribute('aria-labelledby') ?? '').split(' ').map((id) => document.getElementById(id)?.textContent ?? '')
      assert.deepEqual(nameParts, ['Dispatch member', '@author · Implement token refresh in isolated worktree and post handoff when done', '#1Done', '4.2s'], '可访问名称含标题、完整摘要、#seq 徽标、状态灯与耗时')
      await act(async () => {
        dispatchBody!.click()
      })
      assert.deepEqual(spy.drawerCalls, [51], '点击打开成员会话抽屉')
      assert.equal(spy.workbenchCalls.length, 0, '成员行不打开工作台')
    } finally {
      dispatchMount.unmount()
    }

    const jsonOnlyMount = await h.mount(
      spy,
      e(h.components.SwarmToolView, toolViewProps({
        callId: 'call-json-only',
        toolName: 'swarm_dispatch_worker',
        input: { name: 'author', prompt: 'Implement auth' },
        result: JSON.stringify({ workerConversationId: 99, groupId: 'grp-json', name: 'author', postSeq: 8 }),
      })),
    )
    try {
      assert.doesNotMatch(jsonOnlyMount.host.textContent ?? '', /#8/, '无 presentationMeta 时不解析 result 中的 postSeq')
      const staticRow = jsonOnlyMount.host.querySelector<HTMLElement>('.helmx-timeline-row')
      assert.ok(staticRow !== null, '无目标行仍渲染公共 TimelineRow')
      assert.ok(staticRow!.querySelector('button') === null, '无目标行不含任何可点按钮（IO 折叠由宿主 disclosure 提供，本用例未传）')
      assert.equal(staticRow!.getAttribute('aria-expanded'), null, '无目标行不声明 aria-expanded')
      assert.equal(staticRow!.getAttribute('aria-controls'), null, '无目标行不声明 aria-controls')
      assert.ok(staticRow!.querySelector('.helmx-timeline-row-link') === null, '无目标行右侧无跳转提示')
      assert.ok(staticRow!.querySelector('.helmx-timeline-row-chevron') === null, '未提供 disclosure 时不渲染折叠 chevron')
      assert.ok(jsonOnlyMount.host.querySelector('details.tool-call-details') === null, '不再内嵌 ToolCallDetails 展开块')
      await act(async () => {
        staticRow!.click()
      })
      assert.deepEqual(spy.drawerCalls, [51], '点击不可点行绝不解析 result.workerConversationId #99 并打开抽屉')
      assert.ok(jsonOnlyMount.host.querySelector('details.tool-call-details') === null, '点击后也不伪造展开体')
    } finally {
      jsonOnlyMount.unmount()
    }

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
      const m = await h.mount(spy, e(h.components.SwarmToolView, props))
      try {
        assert.match(m.host.textContent ?? '', expected)
      } finally {
        m.unmount()
      }
    }

    const postMount = await h.mount(
      spy,
      e(h.components.SwarmToolView, toolViewProps({
        callId: 'call-2',
        toolName: 'swarm_board_post',
        input: { to: ['verifier'], kind: 'handoff', body: 'Token refresh implemented, ready for review.' },
        result: 'Posted #2 [handoff] -> verifier (wake=true).',
        presentationMeta: { groupId: 'grp-live', postKind: 'handoff', seq: 2 },
      })),
    )
    try {
      const text = postMount.host.textContent ?? ''
      assert.match(text, /Handoff/, 'kind 映射为自然语言动词')
      assert.match(text, /-> @verifier/, '目标自然化')
      assert.match(text, /ready for review/, '正文摘要')
      assert.match(text, /#2/, '#seq 仅作辅助信息')
      assert.ok(postMount.host.querySelector('.helmx-timeline-row-link.lucide-external-link') !== null, '编组目标行右侧同样为 external-link')
      await act(async () => {
        postMount.host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!.click()
      })
      assert.deepEqual(spy.workbenchCalls, ['groups'], '编组级行打开协同工作台面板（短本地 panelId）')
      assert.deepEqual(spy.workbenchParamCalls, [{ groupId: 'grp-live', postSeq: 2 }], '携带聚焦参数 groupId/postSeq')
    } finally {
      postMount.unmount()
    }

    const runningMount = await h.mount(
      spy,
      e(h.components.SwarmToolView, toolViewProps({
        callId: 'call-3',
        toolName: 'swarm_abort_worker',
        input: { groupId: 'grp-live', name: 'someone-new' },
        status: 'running',
        startedAt: 1000,
      })),
    )
    try {
      const staticRow = runningMount.host.querySelector<HTMLElement>('.helmx-timeline-row')
      assert.ok(staticRow !== null, '未知目标行渲染为公共 TimelineRow')
      assert.equal(staticRow!.getAttribute('aria-expanded'), null, '不声明折叠语义')
      assert.match(runningMount.host.textContent ?? '', /Abort member/, '标题与摘要照常展示')
      assert.ok(runningMount.host.querySelector('.helmx-timeline-row button') === null, '整行不存在可点按钮')
      await act(async () => {
        staticRow!.click()
      })
      assert.ok(runningMount.host.querySelector('details.tool-call-details') === null, '点击不展开任何内嵌详情（入口由宿主行首 chevron 提供）')
      assert.deepEqual(spy.drawerCalls, [51], '未新增抽屉调用（未伪造目标）')
      assert.equal(spy.workbenchCalls.length, 1, '未新增工作台调用')
    } finally {
      runningMount.unmount()
    }

    assert.deepEqual(
      spy.actionCalls.map((c) => c.actionId),
      [],
      '纯展示行不触发任何动作',
    )
  })

  test('SwarmToolView：错误态如实展示错误首行与状态灯，zh-CN 显示自然中文摘要', { timeout: 60_000 }, async () => {
    const spy = h.makeSpyCtx({ conversationId: 50 })
    const errMount = await h.mount(
      spy,
      e(h.components.SwarmToolView, toolViewProps({
        callId: 'call-e1',
        toolName: 'swarm_close_group',
        input: { groupId: 'grp-live' },
        status: 'error',
        result: 'swarm_worktree_unmerged: author worktree has 3 unmerged commits\nresolve or keepWorktree',
      })),
    )
    try {
      const text = errMount.host.textContent ?? ''
      assert.match(text, /Close swarm group/)
      assert.match(text, /swarm_worktree_unmerged: author worktree has 3 unmerged commits/, '错误首行原样呈现')
      assert.doesNotMatch(text, /resolve or keepWorktree/, '仅展示首行诊断')
      assert.equal(errMount.host.querySelector('.helmx-timeline-row[data-error]') !== null, true, '错误行样式')
      const light = errMount.host.querySelector('.helmx-status-light')
      assert.equal(errMount.host.querySelectorAll('.helmx-status-light').length, 1, '主状态灯唯一')
      assert.equal(light?.getAttribute('data-tone'), 'failed', '失败灯 tone')
      assert.equal(light?.querySelector('.helmx-sr-only')?.textContent, 'Failed', '失败灯标签')
    } finally {
      errMount.unmount()
    }

    const zhSpy = h.makeSpyCtx({ conversationId: 50, locale: 'zh-CN' })
    const zhMount = await h.mount(
      zhSpy,
      e(h.components.SwarmToolView, toolViewProps({
        callId: 'call-e2',
        toolName: 'swarm_board_post',
        input: { to: ['coordinator'], kind: 'blocker', body: '集成环境不可用，等待基础设施恢复。' },
      })),
      DEFAULT_SWARM_CONVERSATIONS,
    )
    try {
      const text = zhMount.host.textContent ?? ''
      assert.match(text, /黑板发布/, 'zh-CN 工具名')
      assert.match(text, /受阻/, 'kind 自然语言动词')
    } finally {
      zhMount.unmount()
    }
  })

  test('SwarmToolView：status=done+isError=true 与 status=error 同判失败（失败灯、错误样式、错误首行优先），非字符串 result 不编造诊断，running/done 不回归', { timeout: 60_000 }, async () => {
    const spy = h.makeSpyCtx({ conversationId: 50 })
    const lightOf = (host: HTMLElement): HTMLElement | null => host.querySelector('.helmx-status-light')
    const lightLabelOf = (host: HTMLElement): string => lightOf(host)?.querySelector('.helmx-sr-only')?.textContent ?? ''

    // 宿主归一化（buildToolViewProps）保留 ToolTrace 的 status='done'，仅以 isError=true 标记失败；
    // 协议允许该形态，视图不得显示成功色或隐藏错误首行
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
    assert.equal(doneErrorProps.status, 'done', '前置：宿主归一化保留 status=done')
    assert.equal(doneErrorProps.isError, true, '前置：宿主归一化透传 isError=true')
    const doneErrMount = await h.mount(spy, e(h.components.SwarmToolView, doneErrorProps))
    try {
      const row = doneErrMount.host.querySelector<HTMLElement>('.helmx-timeline-row')
      assert.ok(row !== null && row.hasAttribute('data-error') === true, 'done+isError 行挂错误样式')
      assert.equal(lightOf(doneErrMount.host)?.getAttribute('data-tone'), 'failed', 'done+isError 灯为 failed 而非 done')
      assert.equal(lightLabelOf(doneErrMount.host), 'Failed', 'done+isError 标签为 Failed')
      const summary = doneErrMount.host.querySelector('.helmx-timeline-row-summary')
      assert.ok(summary !== null && row!.querySelector('[data-error]') === null, '摘要存在，错误色由行级 data-error 统一承载')
      assert.ok(summary!.closest('.helmx-timeline-row')!.hasAttribute('data-error'), '摘要随行级错误态染红')
      const firstLine = 'swarm_node_offline: node code2 is offline (409)'
      assert.equal(summary?.textContent, firstLine, '跳过前导空行取首个非空诊断行，不拼接后续行')
      assert.equal(summary?.getAttribute('title'), firstLine, 'title 与可见摘要一致')
      assert.doesNotMatch(doneErrMount.host.textContent ?? '', /Implement token refresh/, '错误首行优先于业务摘要')
      assert.match(doneErrMount.host.textContent ?? '', /1\.5s/, '已结束调用照常展示耗时')
      const btn = doneErrMount.host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')
      assert.ok(btn !== null, '失败不丢失成员跳转目标')
      const nameParts = (btn?.getAttribute('aria-labelledby') ?? '').split(' ').map((id) => document.getElementById(id)?.textContent ?? '')
      assert.deepEqual(nameParts, ['Dispatch member', 'swarm_node_offline: node code2 is offline (409)', 'Failed', '1.5s'], '可访问名称携带错误首行（读屏与可见一致）')
      await act(async () => {
        btn!.click()
      })
      assert.deepEqual(spy.drawerCalls, [51], '失败行仍可打开成员会话抽屉')
    } finally {
      doneErrMount.unmount()
    }

    // isError=true 但 result 缺省 / 对象 / 数组：不序列化非字符串冒充诊断，回退业务摘要；失败灯与错误样式仍如实
    const nonStringResults: Array<[string, undefined | Record<string, unknown> | unknown[], 'done' | 'error']> = [
      ['missing', undefined, 'error'],
      ['object', { code: 'swarm_worktree_unmerged' }, 'done'],
      ['array', ['swarm_worktree_unmerged'], 'done'],
    ]
    for (const [label, result, status] of nonStringResults) {
      const m = await h.mount(
        spy,
        e(h.components.SwarmToolView, toolViewProps({
          callId: `call-e-ns-${label}`,
          toolName: 'swarm_abort_worker',
          input: { name: 'author' },
          status,
          isError: true,
          presentationMeta: { workerConversationId: 51, memberName: 'author' },
          ...(result !== undefined ? { result } : {}),
        })),
      )
      try {
        const text = m.host.textContent ?? ''
        assert.equal(lightOf(m.host)?.getAttribute('data-tone'), 'failed', `${label}：失败灯`)
        assert.equal(lightLabelOf(m.host), 'Failed', `${label}：失败标签`)
        assert.ok(m.host.querySelector('.helmx-timeline-row[data-error]') !== null, `${label}：错误样式`)
        assert.equal(m.host.querySelector('.helmx-timeline-row[data-error] .helmx-timeline-row-summary')?.textContent, '@author', `${label}：回退业务摘要并染错误色`)
        assert.doesNotMatch(text, /swarm_worktree_unmerged|object|"code"/, `${label}：不编造诊断文案`)
      } finally {
        m.unmount()
      }
    }

    // 回归：isError 缺省 / 显式 false 的 done 与 running 不得被误判为失败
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
      const m = await h.mount(spy, e(h.components.SwarmToolView, props))
      try {
        assert.equal(lightOf(m.host)?.getAttribute('data-tone'), tone, `${label}：灯 tone`)
        assert.equal(lightLabelOf(m.host), label, `${label}：灯标签`)
        assert.ok(m.host.querySelector('.helmx-timeline-row[data-error]') === null, `${label}：无错误样式`)
        assert.ok(m.host.textContent?.includes(label) === true, `${label}：标签文本在 DOM`)
      } finally {
        m.unmount()
      }
    }
    assert.deepEqual(spy.drawerCalls, [51], '回归行未新增抽屉调用')

    // zh-CN：done+isError 的失败灯与错误首行本地化
    const zhSpy = h.makeSpyCtx({ conversationId: 50, locale: 'zh-CN' })
    const zhErrMount = await h.mount(
      zhSpy,
      e(h.components.SwarmToolView, toolViewProps({
        callId: 'call-e-zh',
        toolName: 'swarm_close_group',
        input: { groupId: 'grp-live' },
        status: 'done',
        isError: true,
        result: 'swarm_worktree_unmerged: author worktree has 3 unmerged commits\nresolve or keepWorktree',
        durationMs: 300,
      })),
      DEFAULT_SWARM_CONVERSATIONS,
    )
    try {
      const text = zhErrMount.host.textContent ?? ''
      assert.match(text, /结单协同编组/, 'zh-CN 工具名')
      assert.equal(lightOf(zhErrMount.host)?.getAttribute('data-tone'), 'failed')
      assert.equal(lightLabelOf(zhErrMount.host), '失败')
      assert.equal(zhErrMount.host.querySelector('.helmx-timeline-row[data-error] .helmx-timeline-row-summary')?.textContent, 'swarm_worktree_unmerged: author worktree has 3 unmerged commits', '错误首行原样呈现')
      assert.doesNotMatch(text, /resolve or keepWorktree/, '仅展示首行诊断')
      assert.match(text, /300ms/, '耗时照常展示')
      assert.ok(zhErrMount.host.querySelector('.helmx-timeline-row[data-error] button.helmx-timeline-row-body') !== null, '编组级失败行保留工作台跳转按钮并挂错误样式')
    } finally {
      zhErrMount.unmount()
    }
  })

  test('SwarmToolView/ActiveTray/Panel DOM 抽查：按组过滤 @member、消费 live.tools 与已归档成员回退', { timeout: 60_000 }, async () => {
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
    const tvSpy = h.makeSpyCtx({ conversationId: 50 })
    const tvMount = await h.mount(
      tvSpy,
      e(h.components.SwarmToolView, toolViewProps({
        toolName: 'swarm_inspect_worker',
        input: { groupId: 'grp-live', name: 'author' },
        result: 'Member @author (#51)',
        presentationMeta: { groupId: 'grp-live', workerConversationId: 51, memberName: 'author' },
      })),
    )
    try {
      const btn = tvMount.host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
      assert.ok(btn.closest('.helmx-timeline-row') !== null, '必须挂载公共 TimelineRow')
      await act(async () => {
        btn.click()
      })
      assert.deepEqual(tvSpy.drawerCalls, [51], '按当前组过滤同短名成员，绝不跳到并发他组 #901')
    } finally {
      tvMount.unmount()
    }

    const scopedLookupSpy = h.makeSpyCtx({ conversationId: 50 })
    const scopedLookupMount = await h.mount(
      scopedLookupSpy,
      e(h.components.SwarmToolView, toolViewProps({
        toolName: 'swarm_inspect_worker',
        input: { groupId: 'grp-live', name: 'author' },
        status: 'running',
        presentationMeta: { groupId: 'grp-live', memberName: 'author' },
      })),
    )
    try {
      const btn = scopedLookupMount.host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
      await act(async () => {
        btn.click()
      })
      assert.deepEqual(scopedLookupSpy.drawerCalls, [51], '省略 workerConversationId 时按当前组查找 #51，不误命中他组 #901')
    } finally {
      scopedLookupMount.unmount()
    }

    h.setStubState({
      docs: { index: coordinatorIndexFixture(), 'board-badges': { byConversation: {} } },
      sessionDocs: { 'builtin:swarm/board-view/50': boardViewFixture() },
      conversationLives: {
        52: {
          conversationId: 52,
          text: '',
          tools: [{ callId: 'c1', toolName: 'bash', input: { command: 'pnpm test:unit' }, status: 'running' }],
          updatedAt: Date.now(),
        },
      },
    })
    const liveTraySpy = h.makeSpyCtx({ conversationId: 50 })
    const liveTray = await h.mount(
      liveTraySpy,
      e(h.components.SwarmActiveTray, { conversation: convSummary(50, '主控', { tags: ['swarm-coordinator'] }) }),
    )
    try {
      assert.match(liveTray.host.textContent ?? '', /pnpm test:unit/)
      await act(async () => {
        liveTray.host.querySelector<HTMLButtonElement>('.sw-tray-bar-toggle')!.click()
      })
      assert.match(liveTray.host.querySelector('.sw-tray-row-live')?.textContent ?? '', /bash: pnpm test:unit/)
    } finally {
      liveTray.unmount()
    }

    const evictedBoard = boardViewFixture()
    ;(evictedBoard.group as { id: string; status: string }).id = 'grp-evicted'
    ;(evictedBoard.group as { status: string }).status = 'closed'
    h.setStubState({ docs: { index: { workers: [], groups: [] }, 'board-badges': { byConversation: {} } }, sessionDocs: {} })
    const calls: Array<{ actionId: string; input: unknown }> = []
    const archWorkerSpy = h.makeSpyCtx({
      conversationId: 52,
      callAction: async (actionId: string, input: unknown) => {
        calls.push({ actionId, input })
        if (actionId === 'board_status') return evictedBoard
        if (actionId === 'board_read') return { groupId: 'grp-evicted', headSeq: 3, posts: evictedBoard.posts }
        return {}
      },
    })
    const archWorkerPanel = await h.mount(
      archWorkerSpy,
      e(h.components.SwarmWorkbenchPanel, {
        conversation: convSummary(52, 'verifier archived', { tags: ['swarm-worker-archived'] }),
      }),
    )
    try {
      assert.match(archWorkerPanel.host.textContent ?? '', /Completed/)
      assert.match(archWorkerPanel.host.textContent ?? '', /helmx\/author/)
      assert.deepEqual(calls, [{ actionId: 'board_status', input: {} }])
      await act(async () => {
        archWorkerPanel.host.querySelector<HTMLButtonElement>('.sw-panel-history-toggle')!.click()
      })
      assert.deepEqual(calls[1], { actionId: 'board_read', input: { groupId: 'grp-evicted', limit: 200 } })
    } finally {
      archWorkerPanel.unmount()
    }
    h.resetDefaultStubs()
  })

  test('SwarmActiveTray：无活跃事项返回 null；working/blocked 成员渲染 HUD 与可展开行，主控视角对两者均可中止', { timeout: 60_000 }, async () => {
    h.setStubState({ docs: { index: coordinatorIndexFixture(), 'board-badges': { byConversation: {} } } })
    const idleSpy = h.makeSpyCtx({ conversationId: 50 })
    const idleMount = await h.mount(idleSpy, e(h.components.SwarmActiveTray, { conversation: convSummary(50, '主控', { tags: ['swarm-coordinator'] }) }))
    try {
      assert.equal(idleMount.host.textContent ?? '', '', '无实时投影时返回 null')
    } finally {
      idleMount.unmount()
    }

    h.setStubState({
      docs: { index: coordinatorIndexFixture(), 'board-badges': { byConversation: {} } },
      sessionDocs: { 'builtin:swarm/board-view/50': boardViewFixture() },
    })

    const coordSpy = h.makeSpyCtx({ conversationId: 50 })
    const coordMount = await h.mount(
      coordSpy,
      e(h.components.SwarmActiveTray, { conversation: convSummary(50, '主控', { tags: ['swarm-coordinator'] }) }),
    )
    try {
      const text = coordMount.host.textContent ?? ''
      assert.match(text, /1 working/, 'working 计数')
      assert.match(text, /1\/2 delivered/, '进度')
      assert.match(text, /handoff/i, '自然语言动态')
      const toggle = coordMount.host.querySelector<HTMLButtonElement>('.sw-tray-bar-toggle')!
      assert.equal(toggle.getAttribute('aria-expanded'), 'false')
      await act(async () => {
        toggle.click()
      })
      const row = coordMount.host.querySelector<HTMLButtonElement>('.sw-tray-row-main')!
      assert.match(coordMount.host.textContent ?? '', /@verifier/, '展开显示在途成员')
      assert.ok(coordMount.host.querySelector('.dock-tray-row-id') === null, '不渲染无意义的 #ID 编号')
      assert.doesNotMatch(row.textContent ?? '', /#52/, '展开行内不得展示 #conversationId')
      await act(async () => {
        row.click()
      })
      assert.deepEqual(coordSpy.drawerCalls, [52], '成员行打开 ConversationDrawer')
      const abortBtn = coordMount.host.querySelector<HTMLButtonElement>('.sw-tray-row-actions .dock-tray-row-abort')
      assert.ok(abortBtn !== null, '主控视角对运行中成员提供真实中止动作')
      assert.equal(abortBtn.getAttribute('aria-label'), 'Abort')
      await act(async () => {
        abortBtn.click()
      })
      assert.deepEqual(
        coordSpy.actionCalls.map((c) => ({ actionId: c.actionId, input: c.input })),
        [{ actionId: 'abort_worker', input: { groupId: 'grp-live', name: 'verifier' } }],
        '中止走 abort_worker 动作',
      )
    } finally {
      coordMount.unmount()
    }

    const workerSpy = h.makeSpyCtx({ conversationId: 51 })
    const workerMount = await h.mount(
      workerSpy,
      e(h.components.SwarmActiveTray, { conversation: convSummary(51, 'author', { tags: ['swarm-worker'] }) }),
    )
    try {
      assert.equal(workerMount.host.textContent ?? '', '', 'Worker 会话直接挂载返回 null（0px 占位）')
      assert.ok(workerMount.host.querySelector('.sw-tray') === null, 'Worker 会话不渲染组级 HUD')
      assert.ok(workerMount.host.querySelector('.sw-tray-workbench') === null, 'Worker 会话不渲染托盘工作台入口')
      assert.deepEqual(workerMount.subscribedSessionKeys, [], 'Worker 会话直接挂载不建立任何 board-view sessionDoc 订阅')
    } finally {
      workerMount.unmount()
    }

    const blockedFixture = boardViewFixture()
    ;(blockedFixture.members as Array<{ liveState: string }>)[1]!.liveState = 'blocked'
    h.setStubState({
      docs: { index: coordinatorIndexFixture(), 'board-badges': { byConversation: {} } },
      sessionDocs: { 'builtin:swarm/board-view/50': blockedFixture },
    })
    const blockedSpy = h.makeSpyCtx({
      conversationId: 50,
      callAction: async (actionId, input, options) => {
        blockedSpy.actionCalls.push({ actionId, input, ...(options !== undefined ? { options } : {}) })
        return { aborted: true, settled: false, workerConversationId: 52, name: 'verifier' }
      },
    })
    const blockedMount = await h.mount(
      blockedSpy,
      e(h.components.SwarmActiveTray, { conversation: convSummary(50, '主控', { tags: ['swarm-coordinator'] }) }),
    )
    try {
      const blockedText = blockedMount.host.textContent ?? ''
      assert.match(blockedText, /1 blocked/, 'blocked 计数')
      const toggle = blockedMount.host.querySelector<HTMLButtonElement>('.sw-tray-bar-toggle')!
      await act(async () => {
        toggle.click()
      })
      const abortBtn = blockedMount.host.querySelector<HTMLButtonElement>('.sw-tray-row-actions .dock-tray-row-abort')
      assert.ok(abortBtn !== null, '主控视角对 blocked 成员同样提供中止动作')
      assert.equal(abortBtn.getAttribute('aria-label'), 'Abort')
      await act(async () => {
        abortBtn.click()
      })
      assert.deepEqual(
        blockedSpy.actionCalls.map((c) => ({ actionId: c.actionId, input: c.input })),
        [{ actionId: 'abort_worker', input: { groupId: 'grp-live', name: 'verifier' } }],
        'blocked 成员中止同样走 abort_worker',
      )
      assert.equal(blockedSpy.notifyCalls.length, 1, 'settled=false 时托盘应弹 warning 提示')
      assert.equal(blockedSpy.notifyCalls[0]!.tone, 'warning')
      assert.match(blockedSpy.notifyCalls[0]!.message, /@verifier.*not settled/i)
    } finally {
      blockedMount.unmount()
    }

    const quietFixture = boardViewFixture()
    for (const m of (quietFixture.members as Array<{ liveState: string }>).slice(1)) m.liveState = 'idle'
    ;(quietFixture.members as Array<{ liveState: string }>)[0]!.liveState = 'idle'
    h.setStubState({
      docs: { index: coordinatorIndexFixture(), 'board-badges': { byConversation: {} } },
      sessionDocs: { 'builtin:swarm/board-view/50': quietFixture },
    })
    const quietSpy = h.makeSpyCtx({ conversationId: 50 })
    const quietMount = await h.mount(quietSpy, e(h.components.SwarmActiveTray, { conversation: convSummary(50, '主控', { tags: ['swarm-coordinator'] }) }))
    try {
      assert.equal(quietMount.host.textContent ?? '', '', '无在途成员时返回 null')
    } finally {
      quietMount.unmount()
    }

    const closedFixture = boardViewFixture()
    ;(closedFixture.group as { status: string }).status = 'closed'
    h.setStubState({
      docs: { index: coordinatorIndexFixture(), 'board-badges': { byConversation: {} } },
      sessionDocs: { 'builtin:swarm/board-view/50': closedFixture },
    })
    const closedSpy = h.makeSpyCtx({ conversationId: 50 })
    const closedMount = await h.mount(closedSpy, e(h.components.SwarmActiveTray, { conversation: convSummary(50, '主控', { tags: ['swarm-coordinator'] }) }))
    try {
      assert.equal(closedMount.host.textContent ?? '', '', '结单组不渲染托盘')
    } finally {
      closedMount.unmount()
    }

    h.resetDefaultStubs()
  })

  test('SwarmActiveTray：12 名并发成员展开后按 ID 固定顺序全量渲染（不置顶 blocked）、去 #ID、耗时常显且第 12 名成员可跳转与中止', { timeout: 60_000 }, async () => {
    const T0 = 1_700_000_000_000
    const NOW = T0 + 95_000
    const members = Array.from({ length: 12 }, (_, idx) => {
      const n = String(idx + 1).padStart(2, '0')
      const isBlocked = idx === 4
      return {
        name: `worker-${n}`,
        conversationId: 101 + idx,
        profileId: 'coder',
        access: 'readwrite',
        isolation: 'worktree',
        nodeId: 'local',
        cwd: `/repo-wt/worker-${n}`,
        worktreeId: `local:/repo-wt/worker-${n}`,
        lifecycle: 'active',
        readCursorSeq: 1,
        pendingWakeupSeq: 1,
        createdAt: T0 + idx * 1_000,
        liveState: isBlocked ? 'blocked' : 'working',
        runStartedAt: NOW - (idx + 5) * 1_000,
        ...(isBlocked ? { pendingAskSince: NOW - 15_000 } : {}),
        turnCount: 0,
      }
    })
    const conversations = [
      convSummary(50, '主控', { tags: ['swarm-coordinator'] }),
      ...members.map((m, idx) =>
        convSummary(m.conversationId, m.name, {
          tags: ['swarm-worker'],
          status: idx === 4 ? 'blocked' : 'working',
          doing: `handling slice ${idx + 1}`,
          runStartedAt: m.runStartedAt,
          ...(idx === 4 ? { pendingAskCount: 1, pendingAskSince: NOW - 15_000 } : {}),
        }),
      ),
    ]
    const twelveBoard = boardViewFixture({
      group: {
        id: 'grp-live',
        title: '12 并发协同组',
        coordinatorConversationId: 50,
        status: 'active',
        activeWorkerCount: 12,
        headSeq: 1,
        createdAt: T0,
        updatedAt: NOW,
      },
      members: [...members].reverse(),
      posts: [],
      activeWorkingMembers: members.map((m) => m.name),
    })

    h.setStubState({
      docs: { index: coordinatorIndexFixture(), 'board-badges': { byConversation: {} } },
      sessionDocs: { 'builtin:swarm/board-view/50': twelveBoard },
    })

    const traySpy = h.makeSpyCtx({ conversationId: 50 })
    const trayMount = await h.mount(
      traySpy,
      e(h.components.SwarmActiveTray, { conversation: convSummary(50, '主控', { tags: ['swarm-coordinator'] }) }),
      conversations,
      { serverNowMs: NOW },
    )
    try {
      assert.match(
        trayMount.host.querySelector('.sw-tray-frontline')?.textContent ?? '',
        /Awaiting approval: handling slice 5/,
        '折叠态顶栏优先提示受阻成员 worker-05',
      )
      const toggle = trayMount.host.querySelector<HTMLButtonElement>('.sw-tray-bar-toggle')!
      await act(async () => {
        toggle.click()
      })

      const rows = [...trayMount.host.querySelectorAll<HTMLElement>('.sw-tray-row')]
      assert.equal(rows.length, 12, '展开后应渲染全部 12 名并发成员')
      assert.equal(trayMount.host.querySelectorAll('.dock-tray-row-id').length, 0, '展开行不得渲染 .dock-tray-row-id')

      for (const [idx, row] of rows.entries()) {
        const expectedName = `@worker-${String(idx + 1).padStart(2, '0')}`
        assert.match(row.textContent ?? '', new RegExp(expectedName), `第 ${idx + 1} 行应固定为 ${expectedName}`)
        const main = row.querySelector<HTMLElement>('.sw-tray-row-main')
        const liveEl = main?.querySelector<HTMLElement>('.sw-tray-row-live') ?? null
        const elapsedEl = main?.querySelector<HTMLElement>('.sw-tray-row-elapsed') ?? null
        const abortBtn = row.querySelector<HTMLButtonElement>('.sw-tray-row-actions .dock-tray-row-abort')
        assert.ok(main !== null, '每行均渲染 .sw-tray-row-main')
        assert.ok(liveEl !== null, '每行均渲染 .sw-tray-row-live')
        assert.ok(elapsedEl !== null, '每行均渲染 .sw-tray-row-elapsed')
        assert.ok(abortBtn !== null, '每行均渲染轻量中止图标按钮')
        const children = [...main.children]
        const liveIdx = children.findIndex((el) => el.classList.contains('sw-tray-row-live'))
        const elapsedIdx = children.findIndex((el) => el.classList.contains('sw-tray-row-elapsed'))
        assert.ok(liveIdx >= 0 && elapsedIdx > liveIdx, '耗时元素必须位于实时动态之后')
      }
      assert.equal(rows[4]!.querySelector('.sw-tray-row-elapsed-warn') !== null, true, '第 5 行的 blocked 成员留在第 5 位且耗时带 warn 色')
      assert.ok(rows[0]!.querySelector('.sw-tray-row-elapsed-warn') === null)

      const twelfthRow = rows[11]!
      assert.match(twelfthRow.textContent ?? '', /@worker-12/, '第 12 行为 worker-12')
      await act(async () => {
        twelfthRow.querySelector<HTMLButtonElement>('.sw-tray-row-main')!.click()
      })
      assert.deepEqual(traySpy.drawerCalls, [112], '点击第 12 行应打开对应子会话抽屉')

      const twelfthAbort = twelfthRow.querySelector<HTMLButtonElement>('.sw-tray-row-actions .dock-tray-row-abort')!
      assert.equal(twelfthAbort.getAttribute('aria-label'), 'Abort')
      await act(async () => {
        twelfthAbort.click()
      })
      assert.deepEqual(
        traySpy.actionCalls.map((c) => ({ actionId: c.actionId, input: c.input })),
        [{ actionId: 'abort_worker', input: { groupId: 'grp-live', name: 'worker-12' } }],
        '点击第 12 行中止图标应触发 worker-12 的 abort_worker',
      )
    } finally {
      trayMount.unmount()
      h.resetDefaultStubs()
    }
  })

  test('SwarmBoardReportCard：26px 单行轨迹与左侧 chevron 原地折叠展开、MarkdownView 渲染、活跃成员页脚与右侧跳转工作台', { timeout: 60_000 }, async () => {
    const spy = h.makeSpyCtx({ conversationId: 50 })
    const reportMount = await h.mount(
      spy,
      e(h.components.SwarmBoardReportCard, {
        conversationId: 50,
        entry: {
          id: 'e-10',
          kind: 'helmx.input',
          data: {
            meta: {
              renderer: 'swarm:board-report',
              groupId: 'grp-live',
              fromSeq: 5,
              toSeq: 5,
              postCount: 1,
              activeWorkingMembers: ['slow'],
              posts: [
                {
                  seq: 5,
                  from: 'fast',
                  to: ['coordinator'],
                  kind: 'done',
                  wake: true,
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
                },
              ],
            },
          },
        },
      }),
    )
    try {
      const headerText = reportMount.host.textContent ?? ''
      assert.match(headerText, /Board message/, '使用标准看板消息标题')
      assert.doesNotMatch(headerText, /Swarm report|协同汇总/, '淘汰旧协同汇总文案')
      assert.match(headerText, /Delivered/, '展示触发帖 kind 徽章')
      assert.match(headerText, /@fast/, '展示发帖人')
      assert.match(headerText, /Fast slice/, '展示首行摘要')
      assert.doesNotMatch(headerText, /Still working/, '折叠态不展示活跃成员页脚')
      assert.ok(reportMount.host.querySelector('.sw-receipt-pill') === null, '已淘汰旧 .sw-receipt-pill')
      assert.ok(reportMount.host.querySelector('.helmx-timeline-row[data-error]') === null, 'done 卡片不挂错误态')

      const toggleBtn = reportMount.host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-disclosure')!
      assert.ok(toggleBtn !== null, '左侧存在折叠按钮')
      assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false', '默认折叠')
      const firstSvg = toggleBtn.querySelector('.helmx-timeline-row-leading')?.firstElementChild ?? null
      assert.ok(firstSvg !== null && firstSvg.classList.contains('helmx-timeline-row-chevron') && firstSvg.classList.contains('lucide-chevron-right'), '折叠按钮 leading 区首位为 chevron-right')
      const navBtn = reportMount.host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
      assert.ok(navBtn !== null, '折叠与导航是兄弟按钮：标题所在 body 是独立导航按钮')
      assert.equal(navBtn.getAttribute('aria-expanded'), null, '导航按钮不声明折叠语义')
      assert.equal(toggleBtn.contains(navBtn) || navBtn.contains(toggleBtn), false, '禁止嵌套按钮')
      assert.ok(reportMount.host.querySelector('.helmx-timeline-row-actions') === null, '工作台跳转进入公共导航语言，不再以裸按钮塞进 actions')

      const bodyId = toggleBtn.getAttribute('aria-controls')!
      assert.ok(bodyId.length > 0)
      const bodyWrap = reportMount.host.querySelector<HTMLElement>(`#${CSS.escape(bodyId)}`)!
      assert.ok(bodyWrap.hasAttribute('hidden'), '折叠态 body 容器带 hidden')
      assert.ok(reportMount.host.querySelector('.sw-receipt-expanded') === null, '折叠态不挂载展开内容')

      await act(async () => {
        toggleBtn.click()
      })
      assert.equal(toggleBtn.getAttribute('aria-expanded'), 'true', '点击左侧按钮原地展开')
      assert.ok(toggleBtn.querySelector('.helmx-timeline-row-chevron')?.classList.contains('lucide-chevron-down') === true, '展开后切换为 chevron-down')
      assert.equal(bodyWrap.hasAttribute('hidden'), false, '展开后移除 hidden')

      const expanded = reportMount.host.querySelector<HTMLElement>('.sw-receipt-expanded')!
      assert.ok(expanded !== null)
      const mdBody = expanded.querySelector<HTMLElement>('.sw-receipt-post-md')!
      assert.ok(mdBody !== null, '展开态经宿主 MarkdownView 渲染正文')
      assert.ok(mdBody.querySelector('strong')?.textContent === 'Fast slice', 'Markdown 加粗真实渲染')
      assert.ok(mdBody.querySelector('code')?.textContent === 'auth.ts', 'Markdown 行内代码真实渲染')
      assert.match(expanded.querySelector('.sw-panel-post-worktree')?.textContent ?? '', /helmx\/fast/, '展示 worktree 快照')
      assert.match(expanded.querySelector('.sw-receipt-post-refs')?.textContent ?? '', /#2/, '展示 refs')
      assert.match(expanded.querySelector('.sw-receipt-active-footer')?.textContent ?? '', /Still working: @slow/, '展开态底部展示仍在执行成员')
      assert.doesNotMatch(expanded.textContent ?? '', /No wake|Woke/, '默认 wake=true 的 done 不渲染多余 wake 标签')

      const openBtn = navBtn
      assert.ok(openBtn.querySelector('.lucide-external-link') !== null, '导航按钮携带 external-link 固定提示')
      await act(async () => {
        openBtn.click()
      })
      assert.deepEqual(spy.workbenchCalls, ['groups'], '点击右侧按钮打开协同工作台面板')
      assert.deepEqual(spy.workbenchParamCalls, [{ groupId: 'grp-live', postSeq: 5 }], '携带 groupId 与 postSeq 参数')
    } finally {
      reportMount.unmount()
    }

    const zhSpy = h.makeSpyCtx({ conversationId: 50, locale: 'zh-CN' })
    const zhMount = await h.mount(
      zhSpy,
      e(h.components.SwarmBoardReportCard, {
        conversationId: 50,
        entry: {
          id: 'e-10-zh',
          kind: 'helmx.input',
          data: {
            meta: {
              renderer: 'swarm:board-report',
              groupId: 'grp-live',
              fromSeq: 5,
              toSeq: 5,
              postCount: 1,
              activeWorkingMembers: ['slow'],
              posts: [
                {
                  seq: 5,
                  from: 'fast',
                  to: ['coordinator'],
                  kind: 'review',
                  wake: true,
                  refs: [],
                  body: '请主控确认接口签名。',
                  createdAt: 1_700_000_009_000,
                },
              ],
            },
          },
        },
      }),
    )
    try {
      const text = zhMount.host.textContent ?? ''
      assert.match(text, /看板消息/, 'zh-CN 标题为看板消息')
      assert.doesNotMatch(text, /协同汇总/, 'zh-CN 淘汰旧协同汇总')
      assert.match(text, /审阅/, 'zh-CN review 徽章')
      await act(async () => {
        zhMount.host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-disclosure')!.click()
      })
      assert.match(zhMount.host.querySelector('.sw-receipt-active-footer')?.textContent ?? '', /仍在执行：@slow/)
    } finally {
      zhMount.unmount()
    }
  })

  test('SwarmBoardReportCard：blocker/stall 默认展开与错误样式、多条合并截断、idleCatchup 与空回执回退', { timeout: 60_000 }, async () => {
    const blockerMount = await h.mount(
      h.makeSpyCtx({ conversationId: 50, locale: 'zh-CN' }),
      e(h.components.SwarmBoardReportCard, {
        conversationId: 50,
        entry: {
          id: 'e-blk',
          kind: 'helmx.input',
          data: {
            meta: {
              renderer: 'swarm:board-report',
              groupId: 'grp-live',
              fromSeq: 4,
              toSeq: 5,
              postCount: 2,
              activeWorkingMembers: [],
              posts: [
                {
                  seq: 4,
                  from: 'author',
                  to: ['coordinator'],
                  kind: 'blocker',
                  wake: true,
                  refs: [],
                  body: 'Integration DB unreachable.',
                  createdAt: 1000,
                },
                {
                  seq: 5,
                  from: 'verifier',
                  to: ['coordinator'],
                  kind: 'comment',
                  wake: false,
                  refs: [],
                  body: 'Standing by.',
                  createdAt: 1100,
                },
              ],
            },
          },
        },
      }),
    )
    try {
      assert.ok(blockerMount.host.querySelector('.helmx-timeline-row[data-error]') !== null, 'blocker 挂错误态')
      const toggle = blockerMount.host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-disclosure')!
      assert.equal(toggle.getAttribute('aria-expanded'), 'true', 'blocker 默认展开')
      assert.match(blockerMount.host.querySelector('.helmx-timeline-row-badges')?.textContent ?? '', /受阻/, '主帖优先挑选 blocker')
      assert.match(blockerMount.host.querySelector('.helmx-timeline-row-secondary')?.textContent ?? '', /@author/, '主帖发帖人不被后续 comment 覆盖')
      assert.match(blockerMount.host.textContent ?? '', /2 条/, '多条消息显示紧凑计数')
      assert.match(blockerMount.host.querySelector('.sw-receipt-expanded')?.textContent ?? '', /Integration DB unreachable\./)
    } finally {
      blockerMount.unmount()
    }

    const stallMount = await h.mount(
      h.makeSpyCtx({ conversationId: 50 }),
      e(h.components.SwarmBoardReportCard, {
        conversationId: 50,
        entry: {
          id: 'e-stall',
          kind: 'helmx.input',
          data: {
            meta: {
              renderer: 'swarm:board-report',
              groupId: 'grp-live',
              fromSeq: 6,
              toSeq: 6,
              postCount: 1,
              posts: [
                {
                  seq: 6,
                  from: 'system',
                  to: ['coordinator'],
                  kind: 'stall',
                  wake: true,
                  refs: [5],
                  body: 'All workers idle without wake.',
                  createdAt: 1200,
                },
              ],
            },
          },
        },
      }),
    )
    try {
      assert.equal(stallMount.host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-disclosure')?.getAttribute('aria-expanded'), 'true', 'stall 默认展开')
      assert.ok(stallMount.host.querySelector('.helmx-timeline-row[data-error]') === null, 'stall 不挂错误红态')
    } finally {
      stallMount.unmount()
    }

    const truncSpy = h.makeSpyCtx({ conversationId: 50, locale: 'zh-CN' })
    const truncMount = await h.mount(
      truncSpy,
      e(h.components.SwarmBoardReportCard, {
        conversationId: 50,
        entry: {
          id: 'e-trunc',
          kind: 'helmx.input',
          data: {
            meta: {
              renderer: 'swarm:board-report',
              groupId: 'grp-live',
              fromSeq: 1,
              toSeq: 22,
              postCount: 22,
              truncatedPostsCount: 2,
              idleCatchup: true,
              posts: [
                {
                  seq: 22,
                  from: 'slow',
                  to: ['coordinator'],
                  kind: 'done',
                  wake: false,
                  refs: [],
                  body: 'Long truncated content…',
                  bodyTruncated: true,
                  createdAt: 1_700_000_019_000,
                },
              ],
            },
          },
        },
      }),
    )
    try {
      const headerText = truncMount.host.textContent ?? ''
      assert.match(headerText, /全员空闲/, 'idleCatchup 使用全员空闲标题')
      assert.match(headerText, /22 条/, '展示总条数')
      await act(async () => {
        truncMount.host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-disclosure')!.click()
      })
      const expText = truncMount.host.querySelector('.sw-receipt-expanded')?.textContent ?? ''
      assert.match(expText, /已省略更早的 2 条消息，可打开工作台查看完整记录/)
      assert.match(expText, /正文已截断，可打开工作台查看全文/)
      assert.match(expText, /未唤醒/, 'done(wake=false) 显示未唤醒徽章')
    } finally {
      truncMount.unmount()
    }

    const emptyMount = await h.mount(
      h.makeSpyCtx({ conversationId: 50 }),
      e(h.components.SwarmBoardReportCard, {
        conversationId: 50,
        entry: {
          id: 'e-empty',
          kind: 'helmx.input',
          data: { meta: { renderer: 'swarm:board-report', groupId: 'grp-live', fromSeq: 8, toSeq: 8, postCount: 1 } },
        },
      }),
    )
    try {
      await act(async () => {
        emptyMount.host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-disclosure')!.click()
      })
      assert.match(emptyMount.host.querySelector('.sw-receipt-expanded')?.textContent ?? '', /No board post details recorded\./)
    } finally {
      emptyMount.unmount()
    }
  })

  test('SwarmBoardWakeupCard：成员唤醒折叠轨迹卡原地展开交接正文并支持跳转工作台', { timeout: 60_000 }, async () => {
    const wakeupSpy = h.makeSpyCtx({ conversationId: 52 })
    const wakeupMount = await h.mount(
      wakeupSpy,
      e(h.components.SwarmBoardWakeupCard, {
        conversationId: 52,
        entry: {
          id: 'e-w1',
          kind: 'helmx.input',
          data: {
            meta: {
              renderer: 'swarm:board-wakeup',
              groupId: 'grp-live',
              workerName: 'verifier',
              fromSeq: 2,
              toSeq: 3,
              postCount: 2,
              posts: [
                {
                  seq: 2,
                  from: 'author',
                  to: ['verifier'],
                  kind: 'handoff',
                  wake: true,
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
                },
                {
                  seq: 3,
                  from: 'author',
                  to: ['verifier'],
                  kind: 'comment',
                  wake: true,
                  refs: [2],
                  body: 'Please also check edge timeout.',
                  createdAt: 1_700_000_029_000,
                },
              ],
            },
          },
        },
      }),
    )
    try {
      const headerText = wakeupMount.host.textContent ?? ''
      assert.match(headerText, /Swarm wakeup/)
      assert.match(headerText, /@author -> @verifier/, '头部展示路由方向')
      assert.match(headerText, /2 posts/)
      assert.ok(wakeupMount.host.querySelector('.sw-receipt-pill') === null)
      const toggle = wakeupMount.host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-disclosure')!
      assert.equal(toggle.getAttribute('aria-expanded'), 'false')
      await act(async () => {
        toggle.click()
      })
      assert.equal(toggle.getAttribute('aria-expanded'), 'true')
      const expanded = wakeupMount.host.querySelector<HTMLElement>('.sw-receipt-expanded')!
      assert.ok(expanded !== null)
      const postEls = expanded.querySelectorAll('.sw-receipt-post')
      assert.equal(postEls.length, 2, '展开态逐条渲染合并消息')
      assert.match(postEls[0]!.querySelector('.sw-receipt-post-md')?.textContent ?? '', /Ready for verification on auth refresh\./)
      assert.doesNotMatch(postEls[0]!.querySelector('.sw-receipt-post-head')?.textContent ?? '', /Woke|No wake/, '默认 handoff(wake=true) 不显多余标签')
      assert.match(postEls[0]!.querySelector('.sw-panel-post-worktree')?.textContent ?? '', /helmx\/author/)
      assert.match(postEls[1]!.querySelector('.sw-receipt-post-head')?.textContent ?? '', /Woke/, 'comment(wake=true) 显示 Woke 偏离徽章')

      await act(async () => {
        wakeupMount.host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!.click()
      })
      assert.deepEqual(wakeupSpy.workbenchCalls, ['groups'])
      assert.deepEqual(wakeupSpy.workbenchParamCalls, [{ groupId: 'grp-live', postSeq: 3 }])
    } finally {
      wakeupMount.unmount()
    }
  })

  test('SwarmBoardReportCard：多条目合并后默认折叠展示多成员徽章/类型计数/seq范围，展开可直达成员抽屉，含 blocker 则默认展开', { timeout: 60_000 }, async () => {
    h.setStubState({ docs: { index: coordinatorIndexFixture() } })
    const entry1 = {
      id: 'e-rep-1',
      kind: 'helmx.input',
      data: {
        meta: {
          renderer: 'swarm:board-report',
          groupId: 'grp-live',
          fromSeq: 1,
          toSeq: 2,
          postCount: 2,
          posts: [
            {
              seq: 1,
              from: 'author',
              to: ['coordinator'],
              kind: 'done',
              wake: true,
              refs: [],
              body: 'Implementation done.',
              createdAt: 1_700_000_001_000,
            },
            {
              seq: 2,
              from: 'verifier',
              to: ['coordinator'],
              kind: 'review',
              wake: false,
              refs: [1],
              body: 'Looks clean.',
              createdAt: 1_700_000_002_000,
            },
          ],
        },
      },
    }
    const entry2 = {
      id: 'e-rep-2',
      kind: 'helmx.input',
      data: {
        meta: {
          renderer: 'swarm:board-report',
          groupId: 'grp-live',
          fromSeq: 3,
          toSeq: 3,
          postCount: 1,
          posts: [
            {
              seq: 3,
              from: 'author',
              to: ['coordinator'],
              kind: 'done',
              wake: true,
              refs: [2],
              body: 'Followup complete.',
              createdAt: 1_700_000_003_000,
            },
          ],
        },
      },
    }

    const aggSpy = h.makeSpyCtx({ conversationId: 50 })
    const aggMount = await h.mount(
      aggSpy,
      e(h.components.SwarmBoardReportCard, {
        conversationId: 50,
        entry: entry1,
        entries: [entry1, entry2],
      }),
    )
    try {
      const toggle = aggMount.host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-disclosure')!
      assert.equal(toggle.getAttribute('aria-expanded'), 'false', '无 blocker/stall 时默认折叠')
      const speakers = [...aggMount.host.querySelectorAll('.helmx-timeline-row-secondary .badge')].map((el) => el.textContent ?? '')
      assert.deepEqual(speakers, ['@author', '@verifier'])
      assert.match(aggMount.host.querySelector('.helmx-timeline-row-badges')?.textContent ?? '', /Delivered ×2/)
      assert.match(aggMount.host.querySelector('.helmx-timeline-row-trailing')?.textContent ?? '', /#1–#3/)
      assert.match(aggMount.host.textContent ?? '', /3 posts/)

      // 展开后每条非 coordinator 记录呈现成员会话跳转按钮（从 index doc 解析 conversationId）
      await act(async () => {
        toggle.click()
      })
      assert.equal(toggle.getAttribute('aria-expanded'), 'true')
      const memberBtns = [...aggMount.host.querySelectorAll<HTMLButtonElement>('.sw-receipt-member-btn')]
      assert.equal(memberBtns.length, 3)
      await act(async () => {
        memberBtns[1]!.click()
      })
      assert.deepEqual(aggSpy.drawerCalls, [52])
    } finally {
      aggMount.unmount()
    }

    const blockerEntry = {
      id: 'e-rep-block',
      kind: 'helmx.input',
      data: {
        meta: {
          renderer: 'swarm:board-report',
          groupId: 'grp-live',
          fromSeq: 4,
          toSeq: 4,
          postCount: 1,
          posts: [
            {
              seq: 4,
              from: 'verifier',
              to: ['coordinator'],
              kind: 'blocker',
              wake: true,
              refs: [3],
              body: 'Tests failed.',
              createdAt: 1_700_000_004_000,
            },
          ],
        },
      },
    }
    const blockerSpy = h.makeSpyCtx({ conversationId: 50, locale: 'zh-CN' })
    const blockerMount = await h.mount(
      blockerSpy,
      e(h.components.SwarmBoardReportCard, {
        conversationId: 50,
        entry: entry1,
        entries: [entry1, blockerEntry],
      }),
    )
    try {
      const toggle = blockerMount.host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-disclosure')!
      assert.equal(toggle.getAttribute('aria-expanded'), 'true', '合并包含 blocker 时默认展开')
      assert.ok(blockerMount.host.querySelector('.helmx-timeline-row[data-error]') !== null)
      const firstKind = blockerMount.host.querySelector('.helmx-timeline-row-badges .badge')
      assert.equal(firstKind?.textContent, '受阻')
    } finally {
      blockerMount.unmount()
      h.resetDefaultStubs()
    }
  })

  test('SwarmSilentExitNudgeCard：默认收起显示看板回帖提醒，展开显示清晰说明（不裸露 XML 标签）并可跳工作台', { timeout: 60_000 }, async () => {
    const nudgeEntry = {
      id: 'e-nudge-1',
      kind: 'helmx.input',
      data: {
        id: 'swarm-nudge:grp-live:author:2',
        origin: 'agent',
        text: '<swarm_silent_exit_nudge group="grp-live" worker="author" taskSeq="2">\nYou finished...\n</swarm_silent_exit_nudge>',
        meta: {
          renderer: 'swarm:silent-exit-nudge',
          groupId: 'grp-live',
          workerName: 'author',
          taskSeq: 2,
        },
      },
    }
    const spy = h.makeSpyCtx({ conversationId: 51, locale: 'zh-CN' })
    const mounted = await h.mount(
      spy,
      e(h.components.SwarmSilentExitNudgeCard, { conversationId: 51, entry: nudgeEntry }),
    )
    try {
      const toggle = mounted.host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-disclosure')!
      assert.equal(toggle.getAttribute('aria-expanded'), 'false')
      assert.match(mounted.host.textContent ?? '', /看板回帖提醒/)
      assert.match(mounted.host.textContent ?? '', /@author/)
      assert.match(mounted.host.textContent ?? '', /#2/)
      assert.doesNotMatch(mounted.host.textContent ?? '', /<swarm_silent_exit_nudge/)

      await act(async () => {
        toggle.click()
      })
      assert.equal(toggle.getAttribute('aria-expanded'), 'true')
      assert.match(mounted.host.querySelector('.sw-receipt-expanded')?.textContent ?? '', /swarm_board_post/)
      assert.doesNotMatch(mounted.host.textContent ?? '', /<swarm_silent_exit_nudge/)

      const openBtn = mounted.host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
      await act(async () => {
        openBtn.click()
      })
      assert.deepEqual(spy.workbenchCalls, ['groups'])
      assert.deepEqual(spy.workbenchParamCalls, [{ groupId: 'grp-live', postSeq: 2 }])
    } finally {
      mounted.unmount()
      h.resetDefaultStubs()
    }
  })
})
