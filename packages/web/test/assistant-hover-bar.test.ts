import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test, vi } from 'vitest'
import type { ConversationEntry, ConversationLive, ConversationSummary } from '@helmx/protocol'
import { actClick, actEvent, ensureHappyDom, flushMicrotasks, withMockClipboard, withMountedRoot } from './helpers/dom-harness.js'
import { makeAssistantEntry, makeConversation, makeTestStore, makeUserEntry } from './helpers/fixtures.js'

ensureHappyDom()

const React = (await import('react')).default
const { renderToString } = await import('react-dom/server')
const { isAssistantTurnBusy } = await import('../src/conversation/timeline-model.js')
type AssistantTurn = import('../src/conversation/timeline-model.js').AssistantTurn
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { timelineTree } = await import('./helpers/timeline-tree.js')
const { assistantEntry, toolCall, toolRes } = await import('./helpers/timeline-entries.js')
const { ConversationPaneError } = await import('../src/conversation/conversation-pane/ConversationPaneStates.js')
const e = React.createElement

const findDetail = () => document.querySelector('.helmx-timeline-detail[role="dialog"]')
const closeDetail = () => actClick(findDetail()?.querySelector('button:has(.lucide-x)'))

const makeTurn = (segments: AssistantTurn['segments'], overrides: Partial<AssistantTurn> = {}): AssistantTurn => ({
  kind: 'assistant', key: 'turn:1', entryIds: [1], segments, live: false, ...overrides,
})
const makeConv = (overrides: Partial<ConversationSummary> = {}) =>
  makeConversation(1, { profileId: 'default', model: '', thinkingLevel: '', completionSeq: 0, createdAt: 100, updatedAt: 200, ...overrides })
const renderTimelineTree = (conv: ConversationSummary, entries: ConversationEntry[],
  { live, locale }: { live?: ConversationLive; locale?: 'en' | 'zh-CN' } = {},
) => timelineTree(conv, entries, locale ? { locale } : {}, { live })

async function openProcess(host: HTMLElement) {
  await actClick(host.querySelector('[data-process-toggle="shell"]'))
  const group = host.querySelector<HTMLButtonElement>('[data-process-toggle="shell"]')!
  const viewport = host.querySelector<HTMLDivElement>('.trace-process-body')!
  const tool = () => viewport.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
  let height = 500, top = 0
  Object.defineProperties(viewport, {
    clientHeight: { value: 200 }, scrollHeight: { get: () => height },
    scrollTop: { get: () => top, set: (value: number) => { top = Math.min(value, height - 200) } },
  })
  return {
    group, viewport, tool, setHeight: (value: number) => { height = value },
    scrollTo: (value: number) => {
      viewport.scrollTop = value
      return actEvent(viewport, new Event('scroll'))
    },
  }
}

test('isAssistantTurnBusy：live、最新 working/blocked、running 工具、active thinking、已结算派工', () => {
  assert.equal(isAssistantTurnBusy(makeTurn([{ kind: 'text', response: { state: 'streaming' }, key: 'txt:1', text: '输出…' }], { live: true }), { id: 1, status: 'idle' }), true)
  const textTurn = makeTurn([{ kind: 'text', response: { state: 'settled' }, key: 'txt:1', text: '已有输出' }])
  assert.equal(isAssistantTurnBusy(textTurn, { id: 1, status: 'working' }, { isLatestTurn: true }), true)
  assert.equal(isAssistantTurnBusy(textTurn, { id: 1, status: 'blocked' }, { isLatestTurn: true }), true)
  assert.equal(isAssistantTurnBusy(textTurn, { id: 1, status: 'working' }, { isLatestTurn: false }), false)

  assert.equal(isAssistantTurnBusy(makeTurn([{ kind: 'tool', key: 't:1', tool: { key: 't:1', toolName: 'bash', status: 'running', isError: false } }]), { id: 1, status: 'idle' }), true)
  assert.equal(isAssistantTurnBusy(makeTurn([{ kind: 'thinking', key: 'th:1', thinking: { key: 'th:1', text: '思考中', active: true } }], { key: 'turn:2', entryIds: [2] }), { id: 1, status: 'idle' }), true)

  const bgTurn = makeTurn([{ kind: 'tool', key: 't:wf', tool: { key: 't:wf', toolName: 'background_job', callId: 'call_bg_1', status: 'done', isError: false } }])
  assert.equal(isAssistantTurnBusy(bgTurn, { id: 1, status: 'working' }, { isLatestTurn: true }), true)

  const subTurn = makeTurn([{ kind: 'tool', key: 't:sub', tool: { key: 't:sub', toolName: 'subagent', callId: 'call_sub_1', status: 'done', isError: false } }])
  assert.equal(isAssistantTurnBusy(subTurn, { id: 1, status: 'idle' }), false)
  for (const status of ['running', 'unknown'] as const) {
    assert.ok(subTurn.segments[0]!.kind === 'tool')
    subTurn.segments[0]!.tool.status = status
    assert.equal(isAssistantTurnBusy(subTurn, { id: 1, status: 'idle' }), true)
  }

  const sgTurn = makeTurn([
    { kind: 'tool', key: 't', tool: { key: 't', callId: 'call', toolName: 'custom_tool', status: 'done', isError: false } },
    { kind: 'tool', key: 'no-id', tool: { key: 'no-id', toolName: 'custom_tool', status: 'done', isError: false } },
  ], { key: 'g' })
  assert.equal(isAssistantTurnBusy(sgTurn, { id: 1 }), false)
})

test('ConversationTimeline：响应中隐藏分叉按钮，多段回复复制只取最终回复且无选项菜单', async () => {
  const convWorking = makeConv({ title: '工作流演示', status: 'working' })
  const simpleEntries = [makeUserEntry('简单演示下工作流编排', { id: 1 }), makeAssistantEntry('正在进行工作流编排…', { id: 2 })]
  assert.doesNotMatch(renderToString(renderTimelineTree(convWorking, simpleEntries, { live: { conversationId: 1, text: '正在进行工作流编排…', tools: [], updatedAt: 210 } })), /Fork a new conversation from here/)
  assert.match(renderToString(renderTimelineTree({ ...convWorking, status: 'idle' }, simpleEntries)), /Fork a new conversation from here/)

  const convIdle = makeConv({ title: '多段回复复制', status: 'idle', completionSeq: 1 })
  const entries: ConversationEntry[] = [
    makeUserEntry('帮我查一下配置', { id: 1 }),
    { id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text: '我先读取配置文件看一下。' }, { type: 'toolCall', id: 'call_1', name: 'read', arguments: { path: 'config.json' } }] }] },
    { id: 3, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'call_1', toolName: 'read', content: [{ type: 'text', text: '{"port":3202}' }] }] },
    { id: 4, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'stop', content: [
      { type: 'text', text: '端口配置为 3202，' }, { type: 'thinking', thinking: '核对' },
      { type: 'text', text: '运行正常。' }, { type: 'thinking', thinking: '完毕' },
    ] }] },
  ]
  await withMockClipboard(async ({ copied }) => {
    await withMountedRoot(renderTimelineTree(convIdle, entries), async ({ host }) => {
      assert.equal(host.querySelector('.msg-ai-block > [data-answer-block]')?.textContent, '端口配置为 3202，运行正常。')
      assert.doesNotMatch(host.querySelector('.msg-ai-process-body')!.textContent!, /端口配置为|运行正常/)
      const copyBtn = host.querySelector<HTMLButtonElement>('.msg-ai-block .msg-ai-footer .msg-hover-bar button[aria-label="Copy"]')!
      assert.ok(copyBtn.classList.contains('btn-icon-xs') && !copyBtn.classList.contains('helmx-copy-menu-trigger'))
      assert.equal(copyBtn.getAttribute('aria-haspopup'), null)
      await actClick(copyBtn); await flushMicrotasks()
      assert.equal(copied.length, 1)
      assert.equal(copied[0], '端口配置为 3202，运行正常。')
    })
  })
})

test('执行过程总开关可以收起和重新展开', async () => {
  const conv = makeConv({ status: 'idle' })
  const entries: ConversationEntry[] = [
    makeUserEntry('检查项目', { id: 1 }),
    { id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text: '我先检查项目。' }, { type: 'toolCall', id: 'call-collapse', name: 'bash', arguments: { command: 'pwd' } }] }] },
    { id: 3, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'call-collapse', toolName: 'bash', content: [{ type: 'text', text: '/repo' }] }] },
    makeAssistantEntry('检查完成。', { id: 4 }),
  ]
  await withMountedRoot(renderTimelineTree(conv, entries, { locale: 'zh-CN' }), async ({ host }) => {
    const toggle = host.querySelector<HTMLButtonElement>('.msg-ai-process .helmx-timeline-row-body')!
    const body = host.querySelector<HTMLElement>('.msg-ai-process-body')!
    assert.equal(toggle.textContent, '执行过程')
    assert.equal(toggle.getAttribute('aria-expanded'), 'false')
    assert.equal(body.hidden, true)
    await actClick(toggle)
    assert.equal(toggle.getAttribute('aria-expanded'), 'true')
    assert.equal(body.hidden, false)
    await actClick(toggle)
    assert.equal(toggle.getAttribute('aria-expanded'), 'false')
    assert.equal(body.hidden, true)
  })

  const working = makeConv({ status: 'working' })
  for (const inspect of [false, true]) {
    await withMountedRoot(renderTimelineTree(working, entries.slice(0, 3), { locale: 'zh-CN' }), async ({ host, rerender }) => {
      const toggle = host.querySelector<HTMLButtonElement>('[data-process-toggle="shell"]')!
      const body = host.querySelector<HTMLElement>('.msg-ai-process-body')!
      const preview = () => Array.from(host.querySelectorAll('.conv-activity-feed .helmx-timeline-row-summary'), el => el.textContent)
      assert.ok(body.hidden)
      assert.deepEqual(preview(), ['我先检查项目。', 'pwd'])
      if (inspect) await actClick(toggle)
      await rerender(renderTimelineTree(working, entries, { locale: 'zh-CN' }))
      const answer = host.querySelector('[data-answer-block="text:1"]')
      assert.equal(answer?.textContent, '检查完成。')
      await rerender(renderTimelineTree(conv, entries, { locale: 'zh-CN' }))
      assert.ok(host.querySelector('[data-answer-block="text:1"]') === answer && host.contains(toggle))
      assert.equal(body.hidden, !inspect)
      assert.ok(toggle.textContent?.includes('执行过程'))
      if (inspect) {
        assert.deepEqual(preview(), [])
        assert.ok(body.querySelector('.trace-group-steps button'))
        await actClick(toggle)
      }
      assert.deepEqual(preview(), ['我先检查项目。', 'pwd'])
      assert.ok(body.hidden)
    })
  }
})

test('收起时命令独占一行，展开查看进度，结算与重新打开历史均不预览最终工具正文', async () => {
  const working = makeConv({ status: 'working', runStartedAt: Date.now() - 10_000 })
  const input = { command: 'pnpm verify' }
  const entries: ConversationEntry[] = [makeUserEntry('验证项目', { id: 1 }), {
    id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'check', name: 'bash', arguments: input }] }],
  }]
  const live = { conversationId: 1, updatedAt: Date.now(), text: '', tools: [
    { callId: 'check', toolName: 'bash', status: 'running' as const, input, result: 'Tests 10 passed\nTests 20 passed' },
  ] }
  const settled = { ...working, status: 'idle' as const }
  const complete: ConversationEntry[] = [...entries, {
    id: 3, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'check', toolName: 'bash', durationMs: 1000, content: [{ type: 'text', text: 'private result 100%' }] }],
  }, makeAssistantEntry('验证完成', { id: 4 })]
  await withMountedRoot(renderTimelineTree(working, entries, { live }), async ({ host, rerender }) => {
    const preview = () => Array.from(host.querySelectorAll('.conv-activity-feed .helmx-timeline-row-summary'), el => el.textContent)
    const lines = ['pnpm verify']
    assert.deepEqual(preview(), lines)
    assert.ok(host.querySelector('.conv-activity-feed [data-running]'))
    assert.ok(host.querySelector('[data-process-toggle="shell"] .helmx-timeline-row-trailing')?.textContent)
    assert.ok(!host.querySelector('.conv-activity-feed .helmx-timeline-row-trailing'))
    const toggle = host.querySelector('[data-process-toggle]')
    await actClick(toggle)
    assert.deepEqual(Array.from(host.querySelectorAll('.trace-group-steps .helmx-timeline-row-summary'), el => el.textContent), ['pnpm verify', 'Tests 10 passed', 'Tests 20 passed'])
    await actClick(toggle)
    await rerender(renderTimelineTree(working, complete))
    assert.deepEqual(preview(), lines)
    await rerender(renderTimelineTree(settled, complete))
    assert.deepEqual(preview(), lines)
    assert.ok(host.querySelector('.conv-activity-feed .lucide-check'))
    assert.ok(!host.querySelector('.conv-activity-feed [data-running]'))
  })
  await withMountedRoot(renderTimelineTree(settled, complete), async ({ host }) => {
    assert.ok(host.querySelector('[data-process-toggle="shell"]'))
    assert.ok(!host.querySelector('.conv-activity-feed'))
  })
})

test('默认列表逐行查阅文件和运行命令，更新输出时保持原行和计时', async () => {
  const now = Date.now()
  const conv = makeConv({ status: 'working', runStartedAt: now - 60_000 })
  const entries: ConversationEntry[] = [makeUserEntry('check', { id: 1 })]
  for (const [i, path] of ['one.ts', 'two.ts'].entries()) {
    entries.push({ id: 2 + 2 * i, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'toolCall', id: path, name: 'read', arguments: { path } }] }] },
      { id: 3 + 2 * i, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: path, toolName: 'read', content: [{ type: 'text', text: `source of ${path}` }] }] })
  }
  const input = { command: 'pnpm build' }
  entries.push({ id: 6, kind: 'pi.assistant', createdAt: now - 55_000, model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'run', name: 'bash', arguments: input }] }] })
  const project = (result = '') => renderTimelineTree(conv, entries, { live: {
    conversationId: 1, text: '', tools: [{ callId: 'run', toolName: 'bash', input, status: 'running', startedAt: now - 36_000, result }], updatedAt: now,
  } })
  await withMountedRoot(project(), async ({ host, rerender }) => {
    const toggle = host.querySelector<HTMLButtonElement>('[data-process-toggle="shell"]')!
    const feed = host.querySelector('.conv-activity-feed')!
    assert.ok(!feed.querySelector('button button') && !feed.textContent?.includes('source of'))
    const buttons = feed.querySelectorAll<HTMLButtonElement>('[data-activity="tool"] button')
    assert.equal(buttons.length, 3)
    assert.match(buttons[0]!.textContent!, /one\.ts/)
    assert.match(buttons[1]!.textContent!, /two\.ts/)
    assert.match(buttons[2]!.textContent!, /pnpm build.*3\ds/)
    await rerender(project('Building 1/2'))
    assert.ok(!feed.querySelector('[data-activity=output]'))
    await actClick(feed.querySelector('[data-activity="tool"] button'))
    assert.match(findDetail()?.textContent ?? '', /source of one.ts/)
    await actClick(findDetail()?.querySelector('button[aria-label="Next step"]'))
    assert.match(findDetail()?.textContent ?? '', /source of two.ts/)
    await closeDetail()
    await actClick(buttons[1]!)
    assert.match(findDetail()?.textContent ?? '', /source of two.ts/)
    await closeDetail()
    await rerender(project('Building 2/2'))
    assert.ok(feed.querySelector('[data-running] button') === buttons[2])
    await actClick(feed.querySelector('[data-running] button'))
    assert.match(findDetail()?.textContent ?? '', /pnpm build.*Building 2\/2/s)
    assert.equal(toggle.getAttribute('aria-expanded'), 'false')
    await closeDetail()
    await actClick(toggle)
    const body = host.querySelector('.trace-process-body')!
    assert.equal(body.querySelectorAll('[data-activity="tool"]').length, 3)
    assert.match(body.textContent ?? '', /one\.ts.*two\.ts.*pnpm build.*Building 2\/2/s)
  })
})

test('四行预览中思考结束后原位显示耗时，工具接续和回合结束保留原行与详情', async () => {
  const conv = makeConv({ status: 'working' })
  const entries = [makeUserEntry('检查文件', { id: 1 })]
  const thinking = '核对文件内容'
  const frame = (live?: ConversationLive, settled = false) => renderTimelineTree(
    settled ? { ...conv, status: 'idle' } : conv, [...entries], { locale: 'zh-CN', live },
  )
  await withMountedRoot(frame({ conversationId: 1, updatedAt: 1, thinking, text: '', tools: [] }), async ({ host, rerender }) => {
    const buttons = () => Array.from(host.querySelectorAll<HTMLButtonElement>('.conv-activity-feed button'))
    const original = buttons()[0]!
    assert.ok(original.querySelector('.spin-slow') && original.textContent?.includes('思考中'))
    await actClick(original)
    const detail = findDetail()!
    const input = { path: 'a.ts' }
    entries.push({ id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', durationMs: 3200,
      content: [{ type: 'thinking', thinking }, toolCall('r', 'read', input)] }] })
    await rerender(frame({ conversationId: 1, updatedAt: 2, text: '', tools: [{ callId: 'r', toolName: 'read', input, status: 'running' }] }))
    assert.ok(buttons()[0] === original && buttons().length === 2)
    assert.ok(!original.querySelector('.spin-slow') && !original.textContent?.includes(thinking))
    assert.match(original.textContent ?? '', /思考.*3\.2s/)
    assert.ok(detail === findDetail() && detail.textContent?.includes(thinking))
    await closeDetail()
    entries.push(toolRes(3, 'r', 'read', { text: 'file contents' }), makeAssistantEntry('完成', { id: 4 }))
    await rerender(frame(undefined, true))
    assert.ok(buttons()[0] === original && buttons()[1]?.textContent?.includes('a.ts'))
    await actClick(original)
    assert.match(findDetail()?.textContent ?? '', /核对文件内容/)
    await actClick(findDetail()?.querySelector('.helmx-timeline-detail-navigation button:last-child'))
    assert.match(findDetail()?.textContent ?? '', /file contents/)
    await closeDetail()
  })
})

test('实时思考落库后原详情保持打开，聚焦的动态行滚出时回到标题', async () => {
  const conv = makeConv({ status: 'working' })
  const user = makeUserEntry('检查', { id: 1 })
  const thinking = '检查输入文件'
  const live = { conversationId: 1, updatedAt: 1, thinking, text: '', tools: [] }
  await withMountedRoot(renderTimelineTree(conv, [user], { live }), async ({ host, rerender }) => {
    const toggle = host.querySelector<HTMLButtonElement>('[data-process-toggle]')!
    const trigger = host.querySelector<HTMLButtonElement>('.conv-activity-feed button')!
    await actClick(trigger)
    const detail = findDetail()!
    const committed: ConversationEntry = { id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', content: [
      { type: 'thinking', thinking }, { type: 'text', text: '完成' },
    ] }] }
    await rerender(renderTimelineTree({ ...conv, status: 'idle' }, [user, committed]))
    assert.ok(detail.isConnected && detail.textContent?.includes(thinking))
    assert.ok(trigger.isConnected && !trigger.querySelector('.spin-slow'))
    await closeDetail()
    const commands = (count: number) => renderTimelineTree(conv, [user], { live: {
      ...live, thinking: '', tools: Array.from({ length: count }, (_, i) => ({
        callId: `cmd-${i}`, toolName: 'shell', input: { command: `command ${i}` }, status: 'running' as const,
      })),
    } })
    await rerender(commands(4))
    const first = host.querySelector<HTMLButtonElement>('.conv-activity-feed button')!
    first.focus()
    assert.ok(document.activeElement === first)
    await rerender(commands(5))
    assert.ok(!first.isConnected && document.activeElement === toggle)
  })
})

test('等待处理只影响尾回合，历史回复保留正文和折叠状态', async () => {
  const entries = [
    makeUserEntry('第一问', { id: 1 }), makeAssistantEntry('历史结论', { id: 2 }),
    makeUserEntry('第二问', { id: 3 }), makeAssistantEntry('等待确认', { id: 4 }),
  ]
  const conv = makeConv({ status: 'blocked', pendingAskCount: 1 })
  await withMountedRoot(renderTimelineTree(conv, entries), async ({ host, rerender }) => {
    const [history, current] = host.querySelectorAll('.msg-ai-block')
    assert.match(history!.textContent!, /历史结论/)
    assert.ok(!history!.querySelector('.msg-ai-process'))
    assert.match(current!.querySelector('.msg-ai-process-body')!.textContent!, /等待确认/)
    await rerender(renderTimelineTree({ ...conv, status: 'idle', pendingAskCount: 0 }, entries))
    assert.ok(!current!.querySelector('.msg-ai-process'))
  })
})

test('限高执行列表跟随更新，翻阅和展开输出后保留阅读状态', async () => {
  const working = makeConv({ status: 'working' })
  const user = makeUserEntry('看命令输出', { id: 1 })
  const call = (index: number) => assistantEntry(index * 2, [toolCall(`cmd-${index}`, 'bash', { command: `echo cmd-${index}` })])
  const result = (index: number) => toolRes(index * 2 + 1, `cmd-${index}`, 'bash', { durationMs: 250, text: `finished-${index}` })
  const live = (partial: string) => ({ conversationId: 1, text: '', updatedAt: 1, tools: [
    { callId: 'cmd-1', toolName: 'bash', status: 'running' as const, result: partial },
  ] })
  const entries = [user, call(1)]
  await withMountedRoot(renderTimelineTree(working, entries, { live: live('partial output') }), async ({ host, rerender }) => {
    const { group, viewport, tool, setHeight, scrollTo } = await openProcess(host)
    const latest = () => host.querySelector<HTMLButtonElement>('.trace-process-latest button')
    const update = (text: string) => rerender(renderTimelineTree(working, entries, { live: live(text) }))
    assert.equal(group.getAttribute('aria-expanded'), 'true')
    assert.ok(viewport.classList.contains('trace-process-limited'))
    await update('more output')
    assert.equal(viewport.scrollTop, 300)
    await scrollTo(80)
    assert.ok(latest() === null)
    setHeight(600)
    await update('latest output')
    assert.equal(viewport.scrollTop, 80)
    // A programmatic disclosure reveal reaching the bottom must not re-enable auto-follow.
    viewport.setAttribute('data-disclosure-scrolling', '')
    await scrollTo(400)
    viewport.removeAttribute('data-disclosure-scrolling')
    setHeight(640)
    await update('after disclosure scroll')
    assert.equal(viewport.scrollTop, 400)
    await actClick(latest())
    assert.equal(viewport.scrollTop, 440)
    assert.ok(latest() === null)

    const first = tool()
    await actClick(first)
    assert.equal(first.getAttribute('aria-haspopup'), 'dialog')
    assert.match(findDetail()?.querySelector('.trace-cmd-head')?.textContent ?? '', /echo cmd-1/)
    assert.match(findDetail()?.querySelector('pre')?.textContent ?? '', /after disclosure scroll/)
    setHeight(700)
    await update('after disclosure scroll\nnew line')
    assert.equal(viewport.scrollTop, 440)
    assert.match(findDetail()?.querySelector('pre')?.textContent ?? '', /new line/)

    await actClick(host.querySelector('button[aria-label="Show full execution list"]'))
    assert.ok(!viewport.classList.contains('trace-process-limited') && tool() === first)
    await actClick(host.querySelector('button[aria-label="Limit execution list height"]'))
    assert.ok(viewport.classList.contains('trace-process-limited') && tool() === first)

    const completed = [user, ...[1, 2, 3, 4].flatMap((index) => [call(index), result(index)])]
    await rerender(renderTimelineTree({ ...working, status: 'idle' }, completed))
    assert.equal(group.getAttribute('aria-expanded'), 'true')
    assert.ok(tool() === first && findDetail())
    assert.equal(viewport.querySelectorAll('button.helmx-timeline-row-body').length, 4)
    assert.match(findDetail()?.querySelector('pre')?.textContent ?? '', /finished-1/)
    await closeDetail()
    if (group.getAttribute('aria-expanded') === 'false') await actClick(group)
    await actClick(group)
    assert.equal(group.getAttribute('aria-expanded'), 'false')
    await rerender(renderTimelineTree(working, completed, { live: { conversationId: 1, text: '', tools: [], updatedAt: 3 } }))
    assert.equal(group.getAttribute('aria-expanded'), 'false')
  })
})

test.each(['wheel', 'bottom', 'latest', 'reading', 'close-output', 'keep-output'])('用户展开后，步骤和详情结算时保持原状 (%s)', async action => {
  const working = makeConv({ status: 'working' })
  const entries: ConversationEntry[] = [
    makeUserEntry('检查步骤', { id: 1 }),
    { id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'call', name: 'bash', arguments: { command: 'echo ok' } }] }] },
  ]
  const liveTree = (updatedAt: number) => renderTimelineTree(working, entries, { live: {
    conversationId: 1, text: '', updatedAt,
    tools: [{ callId: 'call', toolName: 'bash', status: 'running', result: `output ${updatedAt}` }],
  } })
  await withMountedRoot(liveTree(1), async ({ host, rerender }) => {
    const { group, viewport, tool: firstTool, setHeight, scrollTo } = await openProcess(host)
    const tool = firstTool()
    await rerender(liveTree(2))
    assert.equal(viewport.scrollTop, 300)

    if (action === 'wheel') {
      await actEvent(viewport, new WheelEvent('wheel', { deltaY: -1, bubbles: true }))
    } else if (action === 'close-output') {
      await actClick(tool)
      await closeDetail()
    } else {
      if (action === 'keep-output') await actClick(tool)
      await scrollTo(80)
      setHeight(600)
      await rerender(liveTree(3))
      assert.equal(viewport.scrollTop, 80)
      if (action === 'bottom') await scrollTo(400)
      if (action === 'latest' || action === 'keep-output') {
        await actClick(host.querySelector('.trace-process-latest button'))
        assert.equal(viewport.scrollTop, 400)
      }
    }

    const result: ConversationEntry = { id: 3, kind: 'pi.tool-result', model: [{
      role: 'toolResult', toolCallId: 'call', toolName: 'bash', content: [{ type: 'text', text: 'ok' }],
    }] }
    await rerender(renderTimelineTree({ ...working, status: 'idle' }, [...entries, result]))
    assert.equal(group.getAttribute('aria-expanded'), 'true')
    assert.ok(!host.querySelector('.msg-ai-process-body[hidden]'))
    if (action === 'keep-output') {
      assert.match(findDetail()?.querySelector('pre')?.textContent ?? '', /ok/)
      await closeDetail()
      assert.equal(group.getAttribute('aria-expanded'), 'true')
    }
  })
})

test('ConversationTimeline：校准秒表（等待/生成/工具/阻塞/缺起点）与 HIG 按钮尺码对齐', async () => {
  const { observeServerEpoch, resetServerClock } = await import('../src/lib/server-clock.js')
  const now = Date.now()
  resetServerClock()
  // Freeze the wall clock, leaving the real server-time calibration in the render path.
  const frozen = vi.spyOn(Date, 'now').mockReturnValue(now)
  observeServerEpoch(now - 5_000)
  const waitingConv = makeConv({ title: '首 token 等待', status: 'working', runStartedAt: now - 5_000 - 12_400 })
  try {
    await withMountedRoot(renderTimelineTree(waitingConv, [makeUserEntry('开始', { id: 1 })], { locale: 'zh-CN' }), async ({ host, rerender }) => {
      assert.match(host.querySelector('.msg-live-waiting')?.textContent ?? '', /生成中 · 12s/)
      const toolStartedAt = now - 5_000 - 7_200
      const userEntry = makeUserEntry('执行命令', { id: 1 })
      const liveEntries: ConversationEntry[] = [
        userEntry,
        { id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', timestamp: toolStartedAt - 2_000, durationMs: 2_000, content: [{ type: 'toolCall', id: 'call_run', name: 'bash', arguments: { command: 'sleep 10' } }] }] },
      ]
      const initialThinking = { conversationId: 1, text: '', thinking: '先检查配置。', tools: [], updatedAt: toolStartedAt }
      await rerender(renderTimelineTree(waitingConv, [userEntry], { locale: 'zh-CN', live: initialThinking }))
      await actClick(host.querySelector('[data-process-toggle="shell"]'))
      const thinking = host.querySelector<HTMLButtonElement>('.trace-process-group button[aria-haspopup="dialog"]')!
      assert.ok(!thinking.querySelector('.helmx-timeline-row-chevron') && !findDetail())
      await actClick(thinking)
      assert.equal(findDetail()?.querySelector('.thinking-expanded-body')?.textContent, '先检查配置。')
      assert.match(host.querySelector('[data-process-toggle="shell"]')?.textContent ?? '', /执行中12s/)
      await rerender(renderTimelineTree(waitingConv, [userEntry], { locale: 'zh-CN', live: { ...initialThinking, thinking: '先检查配置。再执行命令。', updatedAt: toolStartedAt + 1 } }))
      assert.equal(findDetail()?.querySelector('.thinking-expanded-body')?.textContent, '先检查配置。再执行命令。')
      await closeDetail()

      await rerender(renderTimelineTree(waitingConv, liveEntries, { locale: 'zh-CN', live: { conversationId: 1, text: '正在处理', tools: [{ callId: 'call_run', toolName: 'bash', status: 'running' }], updatedAt: now - 5_000 } }))
      const groupToggle = host.querySelector<HTMLButtonElement>('[data-process-toggle="shell"]')!
      assert.equal(groupToggle.getAttribute('aria-expanded'), 'true')
      const toolRight = host.querySelector('.trace-process-body .helmx-timeline-row-trailing')?.textContent ?? ''
      assert.ok(/\b7s\b/.test(toolRight) && !/7\.\ds/.test(toolRight))
      assert.match(host.querySelector('[data-process-toggle="shell"]')?.textContent ?? '', /执行中12s/)
      assert.ok(!host.querySelector('.msg-live-elapsed'))
      assert.match(host.querySelector('.trace-process-body .helmx-timeline-row-body')?.textContent ?? '', /sleep 10/)
      assert.ok(host.querySelector('.trace-process-body .spin-slow') !== null)
      assert.ok(groupToggle.querySelector('.spin-slow') === null)
      assert.match(host.querySelector('.trace-process-body .helmx-timeline-row-trailing')?.textContent ?? '', /^7s$/)

      const actions = ['git status', 'git diff --stat', 'pnpm build', 'pnpm verify']
      const completedEntries = [userEntry, ...actions.flatMap((command, index) => {
        const callId = `recent_${index}`
        return [
          assistantEntry(2 + index * 2, [toolCall(callId, 'bash', { command })]),
          toolRes(3 + index * 2, callId, 'bash', { text: 'done', durationMs: index >= 2 ? 1_300 + (index - 2) * 600 : undefined }),
        ]
      })]
      const finalLive = { conversationId: 1, text: '正在总结', tools: [], updatedAt: now - 5_000 }
      await rerender(renderTimelineTree(waitingConv, completedEntries, { locale: 'zh-CN', live: finalLive }))
      assert.equal(host.querySelector('[data-process-toggle="shell"]')?.getAttribute('aria-expanded'), 'true')
      assert.match(host.querySelector('[data-process-toggle="shell"]')?.textContent ?? '', /执行中12s/)
      assert.ok(!host.querySelector('.msg-live-elapsed'))
      assert.deepEqual([...host.querySelectorAll('.trace-process-body .helmx-timeline-row-summary')].map((row) => row.textContent), actions)
      assert.equal(host.querySelectorAll('.trace-process-body .lucide-check').length, 4)
      assert.deepEqual([...host.querySelectorAll('.trace-process-body .helmx-timeline-row-body')].map((row) => row.querySelector('.helmx-timeline-row-trailing')?.textContent), [undefined, undefined, '1.3s', '1.9s'])
      await rerender(renderTimelineTree({ ...waitingConv, status: 'idle' }, completedEntries, { locale: 'zh-CN' }))
      assert.equal(host.querySelectorAll('.trace-process-body .helmx-timeline-row-body').length, 4)

      await rerender(renderTimelineTree({ ...waitingConv, status: 'blocked', pendingAskCount: 1, pendingAskSince: now - 5_000 - 15_400 }, liveEntries, { locale: 'zh-CN' }))
      assert.match(host.querySelector('.msg-live-indicator-warn')?.textContent ?? '', /等待审批 · 15s/)
      assert.ok(host.querySelector('.thinking-expanded-body') === null)

      await rerender(renderTimelineTree({ ...waitingConv, runStartedAt: undefined }, liveEntries, { locale: 'zh-CN', live: { conversationId: 1, text: '无起点', tools: [], updatedAt: now - 5_000 } }))
      assert.ok(host.querySelector('.msg-live-elapsed') === null)
    })
  } finally { frozen.mockRestore(); resetServerClock() }

  const errConv = makeConv({ title: '尺码对齐检查', status: 'error', lastError: 'model_error: timeout' })
  await withMountedRoot(renderTimelineTree(errConv, [makeUserEntry('请重试一次', { id: 1 })]), async ({ host, rerender }) => {
    const actions = [...host.querySelectorAll('.msg-human-footer .msg-hover-bar button')]
    assert.ok(actions.length === 3 && actions.every(b => b.classList.contains('btn-icon-xs')))
    const failBtns = [...host.querySelectorAll<HTMLButtonElement>('.callout.callout-error button')]
    assert.ok(failBtns.length === 4 && failBtns.every((b) => b.classList.contains('btn-xs') || b.classList.contains('btn-icon-xs')))

    await rerender(e(HostStoreProviders, { value: makeTestStore({ conversations: [errConv] }) }, e(ConversationPaneError, { conversationId: 1, detailError: 'network timeout', onRetry: () => {} })))
    const errBtns = [...host.querySelectorAll<HTMLButtonElement>('.pane-error-actions button')]
    assert.ok(errBtns.length === 2 && errBtns.every((b) => b.classList.contains('btn-sm')))
  })
})

test('流式回答重复标题避开已有后缀，前文重写后更新锚点，结算保留节点', async () => {
  const { markdownView } = await import('./helpers/markdown-streaming.js')
  const text = '# 标题\n\n## 标题-1\n\n### 标题\n\n## **标题**'
  await markdownView([])({ text, streaming: true }, async ({ host, render }) => {
    const headings = () => [...host.querySelectorAll<HTMLElement>('[data-heading-index]')]
    const ids = () => headings().map(node => [node.dataset.headingIndex, node.id])
    assert.deepEqual(ids(), [['0', '标题'], ['1', '标题-1'], ['2', '标题-2'], ['3', '标题-3']])
    const rewritten = text.replace('# 标题', '# 开始')
    await render({ text: rewritten, streaming: true })
    assert.deepEqual(ids(), [['0', '开始'], ['1', '标题-1'], ['2', '标题'], ['3', '标题-2']])
    const before = headings()
    await render({ text: rewritten, streaming: false })
    assert.ok(before.every((node, index) => headings()[index] === node))
  })
})
