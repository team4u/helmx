import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { ConversationEntry, ConversationSummary } from '@helmx/protocol'
import { actClick, ensureHappyDom, flushMicrotasks, mountDomRoot, settle } from './helpers/dom-harness.js'
import { makeConversation } from './helpers/fixtures.js'

ensureHappyDom()

const React = (await import('react')).default
const { act } = await import('react')
const { renderToString } = await import('react-dom/server')
const { isAssistantTurnBusy } = await import('../src/conversation/timeline-model.js')
type AssistantTurn = import('../src/conversation/timeline-model.js').AssistantTurn
const { makeTestStore: makeMockStore } = await import('./helpers/store.js')
const { HostStoreProviders } = await import('./helpers/host-store.js')

const e = React.createElement
const { ConversationTimeline } = await import('../src/conversation/ConversationTimeline.js')
const { ConversationPaneError } = await import('../src/conversation/conversation-pane/ConversationPaneStates.js')

const makeTurn = (
  segments: AssistantTurn['segments'],
  overrides: Partial<AssistantTurn> = {},
): AssistantTurn => ({
  kind: 'assistant',
  key: 'turn:1',
  entryIds: ['1'],
  segments,
  live: false,
  ...overrides,
})

const makeConv = (overrides: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConversation(1, {
    profileId: 'default',
    model: '',
    thinkingLevel: '',
    completionSeq: 0,
    createdAt: 100,
    updatedAt: 200,
    ...overrides,
  })

const renderTimelineTree = (
  conv: ConversationSummary,
  detailEntries: ConversationEntry[],
  opts: { live?: React.ComponentProps<typeof ConversationTimeline>['live']; locale?: 'en' | 'zh-CN' } = {},
) =>
  e(
    HostStoreProviders,
    { value: makeMockStore({ conversations: [conv], ...(opts.locale ? { locale: opts.locale } : {}) }) },
    e(ConversationTimeline, {
      conversation: conv,
      detailEntries,
      live: opts.live,
      onRequestEdit: () => {},
    }),
  )

// ---------------------------------------------------------------------------
// 1. 状态判定纯函数：isAssistantTurnBusy
// ---------------------------------------------------------------------------

test('isAssistantTurnBusy：turn.live 为 true 时判定为响应中', () => {
  const turn = makeTurn([{ kind: 'text', key: 'txt:1', text: '正在输出…' }], { live: true })
  assert.equal(isAssistantTurnBusy(turn, { id: 1, status: 'idle' }), true)
})

test('isAssistantTurnBusy：最新回合且父会话为 working 或 blocked 时判定为响应中', () => {
  const turn = makeTurn([{ kind: 'text', key: 'txt:1', text: '已有一段输出' }])
  assert.equal(isAssistantTurnBusy(turn, { id: 1, status: 'working' }, { isLatestTurn: true }), true)
  assert.equal(isAssistantTurnBusy(turn, { id: 1, status: 'blocked' }, { isLatestTurn: true }), true)
  assert.equal(isAssistantTurnBusy(turn, { id: 1, status: 'working' }, { isLatestTurn: false }), false)
})

test('isAssistantTurnBusy：回合内有 running 工具或激活的分组步骤时判定为响应中', () => {
  const turnWithRunningTool = makeTurn([
    { kind: 'tool', key: 't:1', tool: { key: 't:1', toolName: 'bash', status: 'running', isError: false } },
  ])
  assert.equal(isAssistantTurnBusy(turnWithRunningTool, { id: 1, status: 'idle' }), true)

  const turnWithActiveStepGroup = makeTurn(
    [
      {
        kind: 'step-group',
        key: 'g:1',
        stepCount: 1,
        active: true,
        steps: [{ kind: 'thinking', thinking: { key: 'th:1', text: '思考中' } }],
      },
    ],
    { key: 'turn:2', entryIds: ['2'] },
  )
  assert.equal(isAssistantTurnBusy(turnWithActiveStepGroup, { id: 1, status: 'idle' }), true)
})

test('isAssistantTurnBusy：后台工具已返回但插件报告活动时仍 busy，终态释放后完成', () => {
  const turn = makeTurn([
    {
      kind: 'tool',
      key: 't:wf',
      tool: { key: 't:wf', toolName: 'background_job', callId: 'call_bg_1', status: 'done', isError: false },
    },
  ])
  assert.equal(isAssistantTurnBusy(turn, { id: 1, status: 'idle' }, { activeToolCallIds: new Set(['call_bg_1']) }),
    true)
  assert.equal(isAssistantTurnBusy(turn, { id: 1, status: 'idle' }, { activeToolCallIds: new Set() }), false)
  assert.equal(isAssistantTurnBusy(turn, { id: 1, status: 'idle' }, { activeToolCallIds: new Set(['another-turn']) }),
    false)
  assert.equal(isAssistantTurnBusy(turn, { id: 1, status: 'working' }, { isLatestTurn: true }), true)
})

test('isAssistantTurnBusy：任意插件工具均按本次工具状态判定，不按工具名称特判', () => {
  const turn = makeTurn([
    {
      kind: 'tool',
      key: 't:sub',
      tool: { key: 't:sub', toolName: 'subagent', callId: 'call_sub_1', status: 'done', isError: false },
    },
  ])
  assert.equal(isAssistantTurnBusy(turn, { id: 1, status: 'idle' }), false)
  for (const status of ['running', 'unknown'] as const) {
    const segment = turn.segments[0]!
    assert.ok(segment.kind === 'tool')
    segment.tool.status = status
    assert.equal(isAssistantTurnBusy(turn, { id: 1, status: 'idle' }), true)
  }
})

test('step-group 中 done 工具的后台活动也参与汇总；没有 callId 的工具不能误关联', () => {
  const turn = makeTurn(
    [
      {
        kind: 'step-group',
        key: 'group',
        stepCount: 2,
        active: false,
        steps: [
          { kind: 'tool', tool: { key: 't', callId: 'call', toolName: 'custom_tool', status: 'done', isError: false } },
          { kind: 'tool', tool: { key: 'no-id', toolName: 'custom_tool', status: 'done', isError: false } },
        ],
      },
    ],
    { key: 'g' },
  )
  assert.equal(isAssistantTurnBusy(turn, { id: 1 }, { activeToolCallIds: new Set(['call']) }), true)
  assert.equal(isAssistantTurnBusy(turn, { id: 1 }, { activeToolCallIds: new Set(['no-id']) }), false)
  assert.equal(isAssistantTurnBusy(turn, { id: 1 }, { activeToolCallIds: new Set() }), false)
})

// ---------------------------------------------------------------------------
// 2. ConversationTimeline 渲染、复制菜单、秒表与 HIG 尺码对齐
// ---------------------------------------------------------------------------

test('ConversationTimeline：agent 回合响应中不显示复制与分叉按钮，完成后才出现', () => {
  const convWorking = makeConv({ title: '工作流演示', status: 'working' })
  const entries: ConversationEntry[] = [
    { id: '1', kind: 'helmx.input', data: { text: '简单演示下工作流编排', origin: 'human' } },
    { id: '2', kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text: '正在进行工作流编排…' }] }] },
  ]

  const htmlDuring = renderToString(
    renderTimelineTree(convWorking, entries, {
      live: { conversationId: 1, text: '正在进行工作流编排…', tools: [], updatedAt: 210 },
    }),
  )
  assert.doesNotMatch(htmlDuring, /Fork a new conversation from here/)

  const htmlSettled = renderToString(renderTimelineTree({ ...convWorking, status: 'idle' }, entries))
  assert.match(htmlSettled, /Fork a new conversation from here/)
})

test('ConversationTimeline：含工具调用的多段回合，复制按钮只复制最后一段助手回复文本', async () => {
  const convIdle = makeConv({ title: '多段回复复制', status: 'idle', completionSeq: 1 })
  const entries: ConversationEntry[] = [
    { id: '1', kind: 'helmx.input', data: { text: '帮我查一下配置', origin: 'human' } },
    {
      id: '2',
      kind: 'pi.assistant',
      model: [
        {
          role: 'assistant',
          content: [
            { type: 'text', text: '我先读取配置文件看一下。' },
            { type: 'toolCall', id: 'call_1', name: 'read', arguments: { path: 'config.json' } },
          ],
        },
      ],
    },
    {
      id: '3',
      kind: 'pi.tool-result',
      model: [{ role: 'toolResult', toolCallId: 'call_1', toolName: 'read',
        content: [{ type: 'text', text: '{"port":3202}' }] }],
    },
    { id: '4', kind: 'pi.assistant',
      model: [{ role: 'assistant', content: [{ type: 'text', text: '端口配置为 3202，运行正常。' }] }] },
  ]

  let copiedText = ''
  const origClipboardDesc = Object.getOwnPropertyDescriptor(globalThis.navigator, 'clipboard')
  Object.defineProperty(globalThis.navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        copiedText = text
      },
    },
  })

  const mounted = await mountDomRoot(renderTimelineTree(convIdle, entries))
  try {
    const copyBtn = mounted.host.querySelector<HTMLButtonElement>(
      '.msg-ai-block .msg-ai-footer .msg-hover-bar button[aria-label="Copy"]',
    )!
    assert.ok(copyBtn !== null)
    assert.equal(copyBtn.classList.contains('btn-icon-xs'), true)
    assert.equal(copyBtn.classList.contains('helmx-copy-menu-trigger'), true)
    assert.equal(copyBtn.getAttribute('aria-haspopup'), 'menu')

    const pickCopyMenuItem = async (label: string) => {
      // Radix DismissableLayer schedules its outside-click bookkeeping through a bare `setTimeout(0)`;
      // drain it before reopening so the stale callback cannot dismiss the freshly opened menu.
      await settle()
      await act(async () => {
        copyBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
        await Promise.resolve()
      })
      await flushMicrotasks()
      const item = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
        el.textContent?.includes(label),
      )
      assert.ok(item !== undefined, label)
      await actClick(item)
      await flushMicrotasks()
    }

    await pickCopyMenuItem('Copy final reply')
    assert.equal(copiedText, '端口配置为 3202，运行正常。')

    await pickCopyMenuItem('Copy full response')
    assert.equal(copiedText, '我先读取配置文件看一下。\n\n端口配置为 3202，运行正常。')

    await mounted.rerender(renderTimelineTree(convIdle, [entries[0]!, entries[3]!]))
    const directBtn = mounted.host.querySelector<HTMLButtonElement>(
      '.msg-ai-block .msg-ai-footer .msg-hover-bar button[aria-label="Copy"]',
    )!
    assert.ok(directBtn !== null && directBtn.getAttribute('aria-haspopup') === null)
    await actClick(directBtn)
    await flushMicrotasks()
    assert.equal(copiedText, '端口配置为 3202，运行正常。')
  } finally {
    mounted.unmount()
    if (origClipboardDesc !== undefined) {
      Object.defineProperty(globalThis.navigator, 'clipboard', origClipboardDesc)
    } else {
      Reflect.deleteProperty(globalThis.navigator, 'clipboard')
    }
  }
})

test('ConversationTimeline：运行中/阻塞回合与首 token 前等待行显示校准秒表，工具行使用共享整秒秒表，缺起点不编造', async () => {
  const { observeServerEpoch, resetServerClock } = await import('../src/lib/server-clock.js')
  const now = Date.now()
  resetServerClock()
  observeServerEpoch(now - 5_000)

  const waitingConv = makeConv({ title: '首 token 等待', status: 'working', runStartedAt: now - 5_000 - 12_400 })
  const mounted = await mountDomRoot(
    renderTimelineTree(waitingConv, [{ id: '1', kind: 'helmx.input', data: { text: '开始', origin: 'human' } }], {
      locale: 'zh-CN',
    }),
  )
  try {
    assert.match(mounted.host.querySelector('.msg-live-waiting')?.textContent ?? '', /生成中 · 12s/)

    const toolStartedAt = now - 5_000 - 7_800
    const liveEntries: ConversationEntry[] = [
      { id: '1', kind: 'helmx.input', data: { text: '执行命令', origin: 'human' } },
      {
        id: '2',
        kind: 'pi.assistant',
        model: [
          {
            role: 'assistant',
            timestamp: toolStartedAt - 2_000,
            durationMs: 2_000,
            content: [{ type: 'toolCall', id: 'call_run', name: 'bash', arguments: { command: 'sleep 10' } }],
          },
        ],
      },
    ]
    await mounted.rerender(
      renderTimelineTree(waitingConv, liveEntries, {
        locale: 'zh-CN',
        live: {
          conversationId: 1,
          text: '正在处理',
          tools: [{ callId: 'call_run', toolName: 'bash', status: 'running' }],
          updatedAt: now - 5_000,
        },
      }),
    )
    assert.match(mounted.host.querySelector('.msg-live-indicator')?.textContent ?? '', /生成中 · 12s/)
    const toolRightText = mounted.host.querySelector('.helmx-timeline-row-trailing')?.textContent ?? ''
    assert.match(toolRightText, /\b7s\b/)
    assert.doesNotMatch(toolRightText, /7\.\ds/)

    const blockedConv = { ...waitingConv, status: 'blocked' as const, pendingAskCount: 1,
      pendingAskSince: now - 5_000 - 15_400 }
    await mounted.rerender(renderTimelineTree(blockedConv, liveEntries, { locale: 'zh-CN' }))
    assert.match(mounted.host.querySelector('.msg-live-indicator-warn')?.textContent ?? '', /等待审批 · 15s/)

    const unanchoredConv = { ...waitingConv, runStartedAt: undefined }
    await mounted.rerender(
      renderTimelineTree(unanchoredConv, liveEntries, {
        locale: 'zh-CN',
        live: { conversationId: 1, text: '无起点', tools: [], updatedAt: now - 5_000 },
      }),
    )
    assert.ok(mounted.host.querySelector('.msg-live-elapsed') === null)
  } finally {
    resetServerClock()
    mounted.unmount()
  }
})

test('HIG 尺码对齐：人类消息复制按钮、失败回合行与 ConversationPaneError 同行操作按钮尺码一致', async () => {
  const errConv = makeConv({ title: '尺码对齐检查', status: 'error', lastError: 'model_error: timeout' })
  const entries: ConversationEntry[] = [{ id: '1', kind: 'helmx.input', data: { text: '请重试一次', origin: 'human' } }]
  const mounted = await mountDomRoot(renderTimelineTree(errConv, entries))
  try {
    const humanCopyBtn = mounted.host.querySelector<HTMLButtonElement>(
      '.msg-human-footer .msg-hover-bar button[aria-label="Copy"]',
    )!
    assert.ok(humanCopyBtn !== null && humanCopyBtn.classList.contains('btn-icon-xs'))

    const failedButtons = [...mounted.host.querySelectorAll<HTMLButtonElement>('.callout.callout-error button')]
    assert.equal(failedButtons.length, 4)
    for (const btn of failedButtons) assert.equal(btn.classList.contains('btn-xs'), true)

    await mounted.rerender(
      e(
        HostStoreProviders,
        { value: makeMockStore({ conversations: [errConv] }) },
        e(ConversationPaneError, { conversationId: 1, detailError: 'network timeout', onRetry: () => {} }),
      ),
    )
    const errBtns = [...mounted.host.querySelectorAll<HTMLButtonElement>('.pane-error-actions button')]
    assert.equal(errBtns.length, 2)
    for (const btn of errBtns) assert.equal(btn.classList.contains('btn-sm'), true)
  } finally {
    mounted.unmount()
  }
})
