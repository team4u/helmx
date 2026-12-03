/**
 * 宿主通用时间线插件接管与 queued 长文本折叠测试：
 * - timeline.renderer 按 matchMeta.renderer 精确接管 helmx.input，未标记输入不受影响；
 * - queuedAgentTextCollapse / HumanMessage 对 agent 长文的折叠、展开/收起与统一灰色胶囊样式。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import type {
  ConversationEntry,
  ConversationLive,
  ConversationSummary,
  PluginUiContribution,
} from '@helmx/protocol'
import { groupUiContributions } from '../src/lib/types.js'
import { resetPluginClientCache, seedPluginClientModule } from '../src/lib/plugin-client.js'
import { buildTimelineItems, queuedAgentTextCollapse } from '../src/conversation/timeline-model.js'
import { buildConversationOutline } from '../src/conversation/outline-model.js'
import { resolveContainmentClass } from '../src/conversation/timeline-containment-model.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { makeTestStore } from './helpers/store.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import { readHostStyles } from './helpers/host-styles.js'

const e = React.createElement

;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as Record<string, unknown>).React = React

// ---------------------------------------------------------------------------
// 1. 宿主派发：matchMeta.renderer 精确接管
// ---------------------------------------------------------------------------

test('宿主派发: renderer 标记的 helmx.input 接管为插件卡，未标记输入不受影响', { timeout: 60_000 }, () => {
  const sampleUi: PluginUiContribution[] = [
    {
      pluginId: 'sample:report',
      surface: 'timeline.renderer',
      spec: {
        id: 'sample-report',
        kinds: ['helmx.input'],
        matchMeta: { renderer: 'sample:report-card' },
        client: { module: 'index.tsx', export: 'SampleReportCard' },
      },
    },
  ]
  const renderers = groupUiContributions(sampleUi).timelineRenderers
  assert.equal(renderers.length, 1)
  assert.equal(renderers[0]!.pluginId, 'sample:report')

  const markedEntry: ConversationEntry = {
    id: '51',
    kind: 'helmx.input',
    data: {
      id: 'sample:report:1',
      text: '后台任务已结算',
      origin: 'agent',
      createdAt: 100,
      meta: { renderer: 'sample:report-card' },
    },
  }
  const items = buildTimelineItems(
    [markedEntry, { id: '52', kind: 'helmx.input', data: { text: '普通输入', origin: 'human' } }],
    { timelineRenderers: renderers },
  )
  assert.equal(items[0]!.kind, 'plugin-card')
  if (items[0]!.kind === 'plugin-card') {
    assert.equal(items[0]!.renderer.pluginId, 'sample:report')
    assert.equal(items[0]!.entryId, '51')
  }
  assert.equal(items[1]!.kind, 'human', '未标记 renderer 的 helmx.input 仍走通用人类消息渲染')
})

// ---------------------------------------------------------------------------
// 2. 排队中的非人类长文本通用折叠（HumanMessage）
// ---------------------------------------------------------------------------

test('queuedAgentTextCollapse: 阈值判定与预览截断', { timeout: 60_000 }, () => {
  assert.equal(queuedAgentTextCollapse('短文本').collapsed, false)
  assert.equal(queuedAgentTextCollapse('a'.repeat(600)).collapsed, false, '不超 600 字符不折叠')
  const long = queuedAgentTextCollapse(`引导语\n${'a'.repeat(700)}`)
  assert.equal(long.collapsed, true)
  assert.ok(long.preview.endsWith('…'))
  const manyLines = queuedAgentTextCollapse(Array.from({ length: 10 }, (_, i) => `行${i}`).join('\n'))
  assert.equal(manyLines.collapsed, true, '超过 8 行即折叠')
})

function makeStore(live: ConversationLive | undefined, entries: ConversationEntry[]): HelmxExternalStore {
  const conversation: ConversationSummary = {
    id: 1, title: '测试会话', profileId: 'assistant', tags: [], cwd: '/tmp',
    model: 'faux/faux-1', thinkingLevel: 'off', status: live !== undefined ? 'working' : 'idle',
    stateChangeSeq: 1, completionSeq: 0, unread: false, pinned: false, pendingAskCount: 0,
    createdAt: 1, updatedAt: 1,
  }
  return makeTestStore({
    conversations: [conversation], conversationDetails: { 1: { ...conversation, entries } },
  })
}

async function mountTimeline(
  live: ConversationLive | undefined,
  entries: ConversationEntry[],
): Promise<{ host: HTMLElement; unmount: () => void }> {
  const store = makeStore(live, entries)
  const { ConversationTimeline } = await import('../src/conversation/ConversationTimeline.js')
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  await act(async () => {
    root.render(
      e(
        HostStoreProviders,
        { value: store },
        e(ConversationTimeline, { conversation: store.getConversations()[0]!, detailEntries: entries, ...(live ? { live } : {}), onRequestEdit: () => {} }),
      ),
    )
  })
  await act(async () => {})
  return {
    host,
    unmount: () => {
      act(() => root.unmount())
      host.remove()
    },
  }
}

test('HumanMessage: 排队 agent 长文折叠可展开收起，复制入口保留；human 不折叠', { timeout: 60_000 }, async () => {
  const reportText = `后台子代理任务已结算。\n${JSON.stringify({ runId: 'wf_q', status: 'completed', result: 'x'.repeat(700), otherRunningTasks: [] })}`
  const live: ConversationLive = {
    conversationId: 1,
    text: '',
    tools: [],
    updatedAt: 9,
    queuedInputs: [
      { id: 'fu-agent', submissionId: '30', text: reportText, mode: 'followUp', origin: 'agent', createdAt: 5 },
      { id: 'fu-human', submissionId: '31', text: `人类排队长文：${'人'.repeat(700)}`, mode: 'followUp', origin: 'human', createdAt: 6 },
    ],
  }
  const { host, unmount } = await mountTimeline(live, [])

  const agentPill = host.querySelector('.msg-human-pill-collapsible')
  assert.ok(agentPill, '排队 agent 长文折叠展示')
  const agentRow = agentPill!.closest('.msg-human-row')
  assert.ok(agentRow !== null, 'agent 排队胶囊外层应包含 .msg-human-row')
  assert.equal(agentRow.classList.contains('msg-human-row-external'), true, 'origin=agent 应附加 .msg-human-row-external')
  assert.equal(agentPill!.classList.contains('msg-human-pill'), true)
  assert.equal(agentPill!.classList.contains('msg-human-pill-queued'), true)
  assert.ok(agentRow.querySelector('.msg-origin-tag') !== null)
  assert.ok(agentRow.querySelector('.msg-human-footer') !== null)
  assert.match(agentPill!.querySelector('.msg-human-collapsed-text')?.textContent ?? '', /后台子代理任务已结算/)
  // 折叠态只见预览，不见全文。
  assert.equal(agentPill!.textContent?.includes('otherRunningTasks'), false)
  const expand = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('Expand full text'))
  assert.ok(expand, '展开按钮存在')
  assert.equal(expand!.getAttribute('aria-expanded'), 'false')
  assert.ok(document.getElementById(expand!.getAttribute('aria-controls')!), '折叠状态控件目标存在')
  expand!.focus()

  act(() => expand!.click())
  assert.equal(expand!.isConnected, true, '展开时保留同一个按钮')
  assert.ok(document.activeElement === expand, '展开时保留键盘焦点')
  const openPill = host.querySelector('.msg-human-pill-collapsible')
  assert.ok(openPill!.textContent?.includes('otherRunningTasks'), '展开后可见全文')
  assert.equal(openPill!.textContent?.includes('Expand full text'), false)
  const collapse = Array.from(host.querySelectorAll('button')).find((b) => b.textContent === 'Collapse')
  assert.ok(collapse, '收起按钮存在')
  assert.equal(collapse!.getAttribute('aria-expanded'), 'true')
  act(() => collapse!.click())
  assert.ok(document.activeElement === expand, '收起时保留键盘焦点')
  assert.equal(host.querySelector('.msg-human-pill-collapsible')?.textContent?.includes('otherRunningTasks'), false)

  // 人类排队长文与正式消息不折叠，也不附加外部来源类名。
  const humanPills = Array.from(host.querySelectorAll('.msg-human-pill')).filter((p) => p.textContent?.includes('人类排队长文'))
  assert.equal(humanPills.length, 1)
  const humanRow = humanPills[0]!.closest('.msg-human-row')
  assert.ok(humanRow !== null, 'human 胶囊外层应包含 .msg-human-row')
  assert.equal(humanRow.classList.contains('msg-human-row-external'), false, 'origin=human 不得附加 .msg-human-row-external')
  assert.equal(humanPills[0]!.classList.contains('msg-human-pill-collapsible'), false, 'human 输入不折叠')
  assert.ok(humanPills[0]!.textContent?.includes('人人人'), 'human 长文直接全文展示')
  unmount()
})

test('HumanMessage: 所有来源和模式的待处理卡片在折叠、展开时使用统一灰色样式', { timeout: 60_000 }, async () => {
  const style = document.createElement('style')
  style.textContent = readHostStyles()
  document.head.appendChild(style)
  const originalTheme = document.documentElement.getAttribute('data-theme')
  const queuedInputs: NonNullable<ConversationLive['queuedInputs']> = []
  for (const origin of ['human', 'agent', 'trigger'] as const) {
    for (const mode of ['steer', 'followUp'] as const) {
      for (const long of [false, true]) {
        const id = `${origin}-${mode}-${long ? 'long' : 'short'}`
        queuedInputs.push({
          id, submissionId: String(queuedInputs.length + 1), origin, mode, createdAt: 5,
          text: `${id}: ${long ? '完整消息'.repeat(200) : '简短消息'}`,
        })
      }
    }
  }
  try {
    for (const theme of ['light', 'dark'] as const) {
      document.documentElement.setAttribute('data-theme', theme)
      const { host, unmount } = await mountTimeline({ conversationId: 1, text: '', tools: [], queuedInputs, updatedAt: 9 }, [])
      try {
        const palette = getComputedStyle(document.documentElement)
        const expectedBackground = palette.getPropertyValue('--bg-subtle').trim()
        const expectedColor = palette.getPropertyValue('--fg-muted').trim()
        assert.ok(expectedBackground && expectedColor)
        const pills = Array.from(host.querySelectorAll<HTMLElement>('.msg-human-pill'))
        assert.equal(pills.length, queuedInputs.length)
        assert.equal(host.querySelectorAll('.msg-human-collapse-btn').length, 4)
        const assertMuted = (pill: HTMLElement): void => {
          const computed = getComputedStyle(pill)
          assert.equal(computed.backgroundColor, expectedBackground)
          assert.equal(computed.color, expectedColor)
          assert.equal(computed.borderTopStyle, 'solid')
          assert.equal(computed.borderLeftStyle, 'solid')
          assert.equal(computed.borderTopWidth, '1px')
          assert.equal(computed.borderLeftWidth, '1px')
          assert.equal(computed.boxShadow, 'none')
          assert.equal(Number(computed.opacity || '1'), 1)
          assert.equal(computed.fontSize, '15px')
          // 正文元素：折叠态为纯文本预览 span，非折叠/展开态为 Markdown 正文（作用域样式对齐胶囊前景色与字号）。
          const body = pill.querySelector('.msg-human-collapsed-text') ?? pill.querySelector('.msg-ai-body')
          assert.ok(body, '胶囊内应存在正文元素（折叠预览或 Markdown 正文）')
          assert.equal(getComputedStyle(body).color, expectedColor)
          assert.equal(getComputedStyle(body).fontSize, '15px')
        }
        for (const pill of pills) {
          assertMuted(pill)
          const toggle = pill.querySelector<HTMLButtonElement>('.msg-human-collapse-btn')
          if (toggle === null) continue
          assert.equal(toggle.getAttribute('aria-expanded'), 'false')
          act(() => toggle.click())
          assert.equal(toggle.getAttribute('aria-expanded'), 'true')
          assertMuted(pill)
          act(() => toggle.click())
          assert.equal(toggle.getAttribute('aria-expanded'), 'false')
          assertMuted(pill)
        }
      } finally {
        unmount()
      }
    }
  } finally {
    style.remove()
    if (originalTheme === null) document.documentElement.removeAttribute('data-theme')
    else document.documentElement.setAttribute('data-theme', originalTheme)
  }
})

test('ConversationTimeline: 暂停态点击丢弃仅调 withdraw 不进编辑；点击立即发送调用 continue', { timeout: 60_000 }, async () => {
  const { conversationsApi } = await import('../src/lib/api.js')
  const { ConversationTimeline } = await import('../src/conversation/ConversationTimeline.js')
  const originalWithdraw = conversationsApi.withdraw
  const originalContinue = conversationsApi.continue
  const withdraws: Array<{ id: number; submissionId: number | string }> = []
  const continues: number[] = []
  const editCalls: unknown[] = []
  conversationsApi.withdraw = (async (id: number, submissionId: number | string) => {
    withdraws.push({ id, submissionId })
    return { status: 'withdrawn' }
  }) as typeof conversationsApi.withdraw
  conversationsApi.continue = (async (id: number) => {
    continues.push(id)
    return { submissionId: 'cont-1' }
  }) as typeof conversationsApi.continue

  const conversation: ConversationSummary = {
    id: 1, title: '测试会话', profileId: 'assistant', tags: [], cwd: '/tmp',
    model: 'faux/faux-1', thinkingLevel: 'off', status: 'idle',
    stateChangeSeq: 1, completionSeq: 0, unread: false, pinned: false, pendingAskCount: 0,
    createdAt: 1, updatedAt: 1,
  }
  const live: ConversationLive = {
    conversationId: 1,
    text: '',
    tools: [],
    updatedAt: 9,
    queuedInputs: [
      { id: 'q-human', submissionId: '31', text: '人类排队消息', mode: 'steer', origin: 'human', createdAt: 5 },
      { id: 'q-agent', submissionId: '32', text: '子代理汇报', mode: 'steer', origin: 'agent', createdAt: 6 },
    ],
  }
  const store = makeTestStore({
    conversations: [conversation],
    conversationDetails: { 1: { ...conversation, entries: [] } },
  })
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  try {
    await act(async () => {
      root.render(
        e(
          HostStoreProviders,
          { value: store },
          e(ConversationTimeline, {
            conversation,
            detailEntries: [],
            live,
            onRequestEdit: (target) => editCalls.push(target),
          }),
        ),
      )
    })
    await act(async () => {})

    const discardBtns = host.querySelectorAll<HTMLButtonElement>('button[aria-label="Discard queued message"]')
    assert.equal(discardBtns.length, 2, 'human 与 agent 排队胶囊均渲染丢弃按钮')
    await act(async () => {
      discardBtns[0]!.click()
    })
    assert.deepEqual(withdraws, [{ id: 1, submissionId: 31 }])
    assert.equal(editCalls.length, 0, '丢弃操作不得触发编辑回填')

    await act(async () => {
      discardBtns[1]!.click()
    })
    assert.deepEqual(withdraws, [
      { id: 1, submissionId: 31 },
      { id: 1, submissionId: 32 },
    ], 'agent 排队胶囊也支持直接丢弃')
    assert.equal(editCalls.length, 0, 'agent 丢弃操作同样不得触发编辑回填')

    const editBtns = host.querySelectorAll<HTMLButtonElement>('button[aria-label="Withdraw queue and edit"]')
    assert.equal(editBtns.length, 2, 'human 与 agent 排队胶囊均渲染撤回并编辑按钮')
    await act(async () => {
      editBtns[1]!.click()
    })
    assert.deepEqual(withdraws, [
      { id: 1, submissionId: 31 },
      { id: 1, submissionId: 32 },
      { id: 1, submissionId: '32' },
    ])
    assert.deepEqual(editCalls, [{ text: '子代理汇报' }], 'agent 排队胶囊点击编辑应撤回并回填文本')

    const sendQueuedBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Send the queued messages now"]')
    assert.ok(sendQueuedBtn, '空闲排队横幅应渲染立即发送按钮')
    await act(async () => {
      sendQueuedBtn!.click()
    })
    assert.deepEqual(continues, [1])
  } finally {
    conversationsApi.withdraw = originalWithdraw
    conversationsApi.continue = originalContinue
    act(() => root.unmount())
    host.remove()
  }
})

test('coalesceAdjacent: 相邻同类插件卡合并为一个卡片，不跨助手回合合并，并聚合大纲搜索文本与解除 containment', { timeout: 60_000 }, () => {
  const sampleUi: PluginUiContribution[] = [
    {
      pluginId: 'ext:reports',
      surface: 'timeline.renderer',
      spec: {
        id: 'coalesced-report',
        matchMeta: { renderer: 'ext:coalesced-report' },
        coalesceAdjacent: true,
        client: { module: 'index.tsx', export: 'Card' },
      },
    },
    {
      pluginId: 'ext:reports',
      surface: 'timeline.renderer',
      spec: {
        id: 'plain-report',
        matchMeta: { renderer: 'ext:plain-report' },
        client: { module: 'index.tsx', export: 'Card' },
      },
    },
  ]
  const grouped = groupUiContributions(sampleUi)
  const makeReport = (id: string, renderer: string, text: string): ConversationEntry => ({
    id,
    kind: 'helmx.input',
    data: { origin: 'agent', text, meta: { renderer } },
  })
  const entries: ConversationEntry[] = [
    makeReport('e1', 'ext:coalesced-report', 'Alpha report'),
    makeReport('e2', 'ext:coalesced-report', 'Beta report'),
    {
      id: 'a1',
      kind: 'pi.assistant',
      model: [{ role: 'assistant', content: [{ type: 'text', text: 'Coordinator reply' }] }],
    },
    makeReport('e3', 'ext:coalesced-report', 'Gamma report'),
    makeReport('e4', 'ext:plain-report', 'Plain one'),
    makeReport('e5', 'ext:plain-report', 'Plain two'),
  ]

  const items = buildTimelineItems(entries, { timelineRenderers: grouped.timelineRenderers })
  assert.deepEqual(
    items.map((it) => it.kind),
    ['plugin-card', 'assistant', 'plugin-card', 'plugin-card', 'plugin-card'],
  )
  const firstCard = items[0]!
  assert.equal(firstCard.kind, 'plugin-card')
  assert.equal(firstCard.entries?.length, 2)
  assert.deepEqual(
    firstCard.entries?.map((e) => e.id),
    ['e1', 'e2'],
  )
  const thirdCard = items[2]!
  assert.equal(thirdCard.kind, 'plugin-card')
  assert.equal(thirdCard.entries, undefined)

  // 大纲聚合所有被合并条目的搜索文本，保持单主入口锚点。
  const outline = buildConversationOutline(items, {}, (_key, vars) => String(vars?.text ?? ''))
  const firstOutlineCard = outline.find((node) => node.kind === 'card' && node.entryId === 'e1')
  assert.ok(firstOutlineCard !== undefined && firstOutlineCard.kind === 'card')
  assert.ok(firstOutlineCard.searchText.includes('Alpha report'))
  assert.ok(firstOutlineCard.searchText.includes('Beta report'))

  // 定位/高亮命中任意被合并条目 ID（如第二条 e2）时，必须整卡解除 CSS containment。
  const clsWhenSecondHighlighted = resolveContainmentClass(
    firstCard,
    { releasedEntryIds: new Set(['e2']), containerWidthPx: 800 },
    true,
  )
  assert.equal(clsWhenSecondHighlighted, '')
  const clsWhenReleasedEmpty = resolveContainmentClass(
    firstCard,
    { releasedEntryIds: new Set(), containerWidthPx: 800 },
    true,
  )
  assert.notEqual(clsWhenReleasedEmpty, '')
})

test('HumanMessage & ConversationTimeline: 运行中 followUp + origin=agent 渲染立即冲刷按钮，且 human/agent 排队均支持编辑与丢弃', { timeout: 60_000 }, async () => {
  const { ConversationTimeline } = await import('../src/conversation/ConversationTimeline.js')
  const { conversationsApi } = await import('../src/lib/api.js')
  const originalPromote = conversationsApi.promote
  const promotes: Array<{ id: number; submissionId: string | number }> = []
  conversationsApi.promote = async (id, submissionId) => {
    promotes.push({ id, submissionId })
    return { status: 'promoted' }
  }

  const baseConv: ConversationSummary = {
    id: 1,
    title: '测试冲刷',
    profileId: 'assistant',
    tags: [],
    cwd: '/tmp',
    model: 'faux/faux-1',
    thinkingLevel: 'off',
    status: 'working',
    stateChangeSeq: 1,
    completionSeq: 0,
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    createdAt: 1,
    updatedAt: 1,
  }
  const live: ConversationLive = {
    conversationId: 1,
    text: '',
    thinking: '',
    tools: [],
    updatedAt: 10,
    queuedInputs: [
      { id: 'q-fu-agent', submissionId: '51', text: 'agent 排队汇报', mode: 'followUp', origin: 'agent', createdAt: 5 },
      { id: 'q-st-agent', submissionId: '52', text: 'agent 已 steer', mode: 'steer', origin: 'agent', createdAt: 6 },
      { id: 'q-fu-human', submissionId: '53', text: 'human 排队消息', mode: 'followUp', origin: 'human', createdAt: 7 },
    ],
  }

  const store = makeTestStore({
    conversations: [baseConv],
    conversationDetails: { 1: { ...baseConv, entries: [] } },
  })
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  try {
    await act(async () => {
      root.render(
        e(
          HostStoreProviders,
          { value: store },
          e(ConversationTimeline, {
            conversation: baseConv,
            detailEntries: [],
            live,
            onRequestEdit: () => {},
          }),
        ),
      )
    })
    await act(async () => {})

    const flushBtns = host.querySelectorAll<HTMLButtonElement>('button.msg-queued-promote-btn')
    assert.equal(flushBtns.length, 1, '仅运行中的 followUp + origin=agent 渲染立即冲刷按钮')
    assert.equal(host.querySelectorAll('button[aria-label="Discard queued message"]').length, 3, 'human 与 agent 排队胶囊均渲染丢弃按钮')
    assert.equal(host.querySelectorAll('button[aria-label="Withdraw queue and edit"]').length, 3, 'human 与 agent 排队胶囊均渲染撤回并编辑按钮')
    await act(async () => {
      flushBtns[0]!.click()
    })
    assert.deepEqual(promotes, [{ id: 1, submissionId: 51 }])

    // 暂停态（idle）不渲染立即冲刷按钮（暂停态已有顶部“立即发送”入口）。
    const pausedConv: ConversationSummary = { ...baseConv, status: 'idle' }
    await act(async () => {
      root.render(
        e(
          HostStoreProviders,
          { value: store },
          e(ConversationTimeline, {
            conversation: pausedConv,
            detailEntries: [],
            live,
            onRequestEdit: () => {},
          }),
        ),
      )
    })
    assert.equal(host.querySelectorAll('button.msg-queued-promote-btn').length, 0, '暂停态不应渲染立即冲刷按钮')
  } finally {
    conversationsApi.promote = originalPromote
    act(() => root.unmount())
    host.remove()
  }
})

test('queuedInputs 携带 meta.renderer 时渲染为插件卡：支持 steer/followUp、立即冲刷、暂停横幅、containment 豁免、无闪烁转正与不提前合并', { timeout: 60_000 }, async () => {
  const { ConversationTimeline } = await import('../src/conversation/ConversationTimeline.js')
  const { conversationsApi } = await import('../src/lib/api.js')
  const originalPromote = conversationsApi.promote
  const promotes: Array<{ id: number; submissionId: string | number }> = []
  conversationsApi.promote = async (id, submissionId) => {
    promotes.push({ id, submissionId })
    return { status: 'promoted' }
  }

  const rendererUi: PluginUiContribution[] = [
    {
      pluginId: 'ext:reports',
      surface: 'timeline.renderer',
      spec: {
        id: 'queued-report-card',
        kinds: ['helmx.input'],
        matchMeta: { renderer: 'ext:queued-report' },
        coalesceAdjacent: true,
        client: { module: 'index.tsx', export: 'QueuedReportCard' },
      },
    },
  ]
  const grouped = groupUiContributions(rendererUi)

  function QueuedReportCard(props: { entry: ConversationEntry }) {
    const data = props.entry.data as { text?: string; meta?: { title?: string } } | undefined
    return e('div', { 'data-testid': 'queued-report-card' }, data?.meta?.title ?? data?.text ?? 'card')
  }
  seedPluginClientModule('ext:reports', 'index.tsx', { QueuedReportCard })

  const settledEntry: ConversationEntry = {
    id: '80',
    kind: 'helmx.input',
    data: {
      id: 'req-settled',
      text: 'settled report',
      origin: 'agent',
      createdAt: 1,
      meta: { renderer: 'ext:queued-report', title: 'Settled Card' },
    },
  }
  const qSteer: NonNullable<ConversationLive['queuedInputs']>[number] = {
    id: 'req-steer',
    submissionId: '91',
    text: 'steer report raw',
    mode: 'steer',
    origin: 'agent',
    createdAt: 2,
    meta: { renderer: 'ext:queued-report', title: 'Steer Card' },
  }
  const qFollow1: NonNullable<ConversationLive['queuedInputs']>[number] = {
    id: 'req-fu-1',
    submissionId: '92',
    text: 'followup report 1',
    mode: 'followUp',
    origin: 'agent',
    createdAt: 3,
    meta: { renderer: 'ext:queued-report', title: 'FollowUp Card 1' },
  }
  const qFollow2: NonNullable<ConversationLive['queuedInputs']>[number] = {
    id: 'req-fu-2',
    submissionId: '93',
    text: 'followup report 2',
    mode: 'followUp',
    origin: 'agent',
    createdAt: 4,
    meta: { renderer: 'ext:queued-report', title: 'FollowUp Card 2' },
  }

  // 1) Pure model: queued items match renderer, preserve key across queued->settled, and never coalesce in queue.
  const queuedItems = buildTimelineItems([settledEntry], {
    live: {
      conversationId: 1,
      text: '',
      tools: [],
      updatedAt: 10,
      queuedInputs: [qSteer, qFollow1, qFollow2],
    },
    timelineRenderers: grouped.timelineRenderers,
  })
  assert.deepEqual(
    queuedItems.map((it) => it.kind),
    ['plugin-card', 'plugin-card', 'plugin-card', 'plugin-card'],
    'queued plugin cards must stay distinct and never coalesce with settled or sibling queued cards',
  )
  assert.equal(queuedItems[0]!.key, 'card:id:req-settled')
  assert.equal(queuedItems[1]!.key, 'card:id:req-steer')
  if (queuedItems[1]!.kind === 'plugin-card') {
    assert.equal(queuedItems[1]!.queuedMode, 'steer')
    assert.equal(queuedItems[1]!.origin, 'agent')
    assert.equal(queuedItems[1]!.queuedSubmissionId, '91')
  }
  assert.equal(resolveContainmentClass(queuedItems[1]!, { releasedEntryIds: new Set() }, true), '', 'queued plugin-card must bypass CSS containment')

  const settledAfter = buildTimelineItems(
    [
      settledEntry,
      {
        id: '81',
        kind: 'helmx.input',
        data: { id: 'req-steer', text: qSteer.text, origin: 'agent', createdAt: 2, meta: qSteer.meta },
      },
    ],
    { timelineRenderers: grouped.timelineRenderers },
  )
  assert.equal(settledAfter.length, 1, 'settled adjacent coalescing works normally')
  const singleSettled = buildTimelineItems(
    [
      {
        id: '81',
        kind: 'helmx.input',
        data: { id: 'req-steer', text: qSteer.text, origin: 'agent', createdAt: 2, meta: qSteer.meta },
      },
    ],
    { timelineRenderers: grouped.timelineRenderers },
  )
  assert.equal(singleSettled[0]!.key, queuedItems[1]!.key, 'stable card:id:<id> key prevents remount flicker on queued->settled transition')

  // 2) DOM rendering: queued plugin cards render .timeline-plugin-card-queued + queued head + Flush now + paused notice, and fall back when plugin disabled.
  const baseConv: ConversationSummary = {
    id: 1,
    title: '测试排队卡片',
    profileId: 'assistant',
    tags: [],
    cwd: '/tmp',
    model: 'faux/faux-1',
    thinkingLevel: 'off',
    status: 'working',
    stateChangeSeq: 1,
    completionSeq: 0,
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    createdAt: 1,
    updatedAt: 1,
  }
  const store = makeTestStore({
    conversations: [baseConv],
    conversationDetails: { 1: { ...baseConv, entries: [] } },
    uiContributions: rendererUi,
    plugins: [
      {
        id: 'ext:reports',
        name: 'Reports',
        version: '0.1.0',
        enabled: true,
        status: 'active',
        hooks: [],
        actions: [],
        tools: [],
        clientHashes: { 'index.tsx': 'seeded' },
      },
    ],
  })
  const live: ConversationLive = {
    conversationId: 1,
    text: '',
    tools: [],
    updatedAt: 10,
    queuedInputs: [qSteer, qFollow1],
  }

  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  try {
    await act(async () => {
      root.render(
        e(
          HostStoreProviders,
          { value: store },
          e(ConversationTimeline, {
            conversation: baseConv,
            detailEntries: [],
            live,
            onRequestEdit: () => {},
          }),
        ),
      )
    })
    await act(async () => {})

    assert.equal(host.querySelectorAll('.timeline-plugin-card-queued').length, 2)
    assert.equal(host.querySelectorAll('[data-testid="queued-report-card"]').length, 2)
    assert.equal(host.querySelectorAll('.msg-human-pill').length, 0, '命中插件卡的排队消息不得退回普通气泡')
    assert.match(host.textContent ?? '', /Steer · injected at the next step boundary/)
    assert.match(host.textContent ?? '', /Queued · sent after the current turn ends/)

    const flushBtns = host.querySelectorAll<HTMLButtonElement>('button.msg-queued-promote-btn')
    assert.equal(flushBtns.length, 1, '仅 followUp + origin=agent 排队卡片渲染立即冲刷按钮')
    await act(async () => {
      flushBtns[0]!.click()
    })
    assert.deepEqual(promotes, [{ id: 1, submissionId: 92 }])

    // Paused (idle) state counts queued plugin cards in QueuedIdleNotice and hides Flush now.
    const pausedConv: ConversationSummary = { ...baseConv, status: 'idle' }
    await act(async () => {
      root.render(
        e(
          HostStoreProviders,
          { value: store },
          e(ConversationTimeline, {
            conversation: pausedConv,
            detailEntries: [],
            live,
            onRequestEdit: () => {},
          }),
        ),
      )
    })
    assert.match(host.textContent ?? '', /Paused with 2 queued message\(s\)\./)
    assert.equal(host.querySelectorAll('button.msg-queued-promote-btn').length, 0)

    // Disabling the plugin (removing its ui contribution) immediately falls back queued cards to TimelineHumanMessage.
    act(() => {
      store.updateLive((prev) => ({
        ...prev,
        plugins: prev.plugins.map((p) =>
          p.id === 'ext:reports' ? { ...p, enabled: false, status: 'disabled' as const } : p,
        ),
        uiContributions: [],
      }))
    })
    await act(async () => {})
    assert.equal(host.querySelectorAll('[data-testid="queued-report-card"]').length, 0)
    assert.equal(host.querySelectorAll('.msg-human-pill').length, 2)
  } finally {
    conversationsApi.promote = originalPromote
    resetPluginClientCache()
    act(() => root.unmount())
    host.remove()
  }
})
