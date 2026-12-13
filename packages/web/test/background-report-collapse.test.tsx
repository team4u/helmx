/**
 * 宿主通用时间线插件接管与 queued 长文本折叠测试。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationEntry, ConversationLive, ConversationSummary, PluginUiContribution } from '@helmx/protocol'
import { TooltipProvider } from '@helmx/ui'
import { groupUiContributions } from '../src/lib/types.js'
import { resetPluginClientCache, seedPluginClientModule } from '../src/lib/plugin-client.js'
import { buildTimelineItems, queuedAgentTextCollapse } from '../src/conversation/timeline-model.js'
import { buildConversationOutline } from '../src/conversation/outline-model.js'
import { resolveContainmentClass } from '../src/conversation/timeline-containment-model.js'
import { ConversationPane } from '../src/conversation/ConversationPane.js'
import { ConversationTimeline } from '../src/conversation/ConversationTimeline.js'
import { conversationsApi } from '../src/lib/api.js'
import { findVisibleComposerEditor, readComposerText, waitForComposerEditor } from './helpers/composer-editor-harness.js'
import { actClick, flushAct, withMountedRoot, type MountedDomRoot } from './helpers/dom-harness.js'
import { makeConversation, makePlugin } from './helpers/fixtures.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { readHostStyles } from './helpers/host-styles.js'
import { makeTestStore } from './helpers/store.js'
type MockStoreOptions = Parameters<typeof makeTestStore>[0]

const e = React.createElement
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, React })

const makeConv = (overrides: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConversation(1, {
    title: '测试会话',
    cwd: '/tmp',
    model: 'faux/faux-1',
    thinkingLevel: 'off',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  })

async function withTimeline(
  opts: {
    conversation?: ConversationSummary
    live?: ConversationLive
    entries?: ConversationEntry[]
    storeOpts?: MockStoreOptions
    onRequestEdit?: (target: unknown) => void
  },
  fn: (
    ctx: MountedDomRoot & {
      store: ReturnType<typeof makeTestStore>
      renderConv: (c: ConversationSummary) => Promise<void>
    },
  ) => Promise<void>,
): Promise<void> {
  const entries = opts.entries ?? []
  const conversation = opts.conversation ?? makeConv({ status: opts.live !== undefined ? 'working' : 'idle' })
  const store = makeTestStore({
    conversations: [conversation],
    conversationDetails: { [conversation.id]: { ...conversation, entries } },
    ...opts.storeOpts,
  })
  const makeEl = (c: ConversationSummary) =>
    e(
      HostStoreProviders,
      { value: store },
      e(ConversationTimeline, {
        conversation: c,
        detailEntries: entries,
        ...(opts.live ? { live: opts.live } : {}),
        onRequestEdit: opts.onRequestEdit ?? (() => {}),
      }),
    )
  await withMountedRoot(makeEl(conversation), async (m) => {
    await flushAct()
    await fn({ ...m, store, renderConv: (c) => m.rerender(makeEl(c)) })
  })
}

test('宿主派发: renderer 标记的 helmx.input 接管为插件卡，未标记输入不受影响', () => {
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

  const items = buildTimelineItems(
    [
      {
        id: '51',
        kind: 'helmx.input',
        data: {
          id: 'sample:report:1',
          text: '后台任务已结算',
          origin: 'agent',
          createdAt: 100,
          meta: { renderer: 'sample:report-card' },
        },
      },
      { id: '52', kind: 'helmx.input', data: { text: '普通输入', origin: 'human' } },
    ],
    { timelineRenderers: renderers },
  )
  assert.equal(items[0]!.kind, 'plugin-card')
  if (items[0]!.kind === 'plugin-card') {
    assert.equal(items[0]!.renderer.pluginId, 'sample:report')
    assert.equal(items[0]!.entryId, '51')
  }
  assert.equal(items[1]!.kind, 'human')
})

test('queuedAgentTextCollapse: 阈值判定与预览截断', () => {
  assert.equal(queuedAgentTextCollapse('短文本').collapsed, false)
  assert.equal(queuedAgentTextCollapse('a'.repeat(600)).collapsed, false)
  const long = queuedAgentTextCollapse(`引导语\n${'a'.repeat(700)}`)
  assert.equal(long.collapsed, true)
  assert.ok(long.preview.endsWith('…'))
  assert.equal(queuedAgentTextCollapse(Array.from({ length: 10 }, (_, i) => `行${i}`).join('\n')).collapsed, true)
})

test('HumanMessage: 排队 agent 长文折叠可展开收起，复制入口保留；human 不折叠', async () => {
  const reportText = `后台子代理任务已结算。\n${JSON.stringify({
    runId: 'wf_q',
    status: 'completed',
    result: 'x'.repeat(700),
    otherRunningTasks: [],
  })}`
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
  await withTimeline({ live }, async ({ host }) => {
    const agentPill = host.querySelector('.msg-human-pill-collapsible')!
    assert.ok(agentPill)
    const agentRow = agentPill.closest('.msg-human-row')!
    assert.ok(agentRow !== null && agentRow.classList.contains('msg-human-row-external'))
    assert.ok(agentPill.classList.contains('msg-human-pill') && agentPill.classList.contains('msg-human-pill-queued'))
    assert.ok(agentRow.querySelector('.msg-origin-tag') !== null &&
      agentRow.querySelector('.msg-human-footer') !== null)
    assert.match(agentPill.querySelector('.msg-human-collapsed-text')?.textContent ?? '', /后台子代理任务已结算/)
    assert.equal(agentPill.textContent?.includes('otherRunningTasks'), false)

    const expand = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Expand full text'))!
    assert.ok(expand && expand.getAttribute('aria-expanded') === 'false')
    assert.ok(document.getElementById(expand.getAttribute('aria-controls')!))
    expand.focus()

    await actClick(expand)
    assert.equal(expand.isConnected, true)
    assert.ok(document.activeElement === expand)
    const openPill = host.querySelector('.msg-human-pill-collapsible')!
    assert.ok(openPill.textContent?.includes('otherRunningTasks'))
    assert.equal(openPill.textContent?.includes('Expand full text'), false)

    const collapse = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Collapse')!
    assert.ok(collapse && collapse.getAttribute('aria-expanded') === 'true')
    await actClick(collapse)
    assert.ok(document.activeElement === expand)
    assert.equal(host.querySelector('.msg-human-pill-collapsible')?.textContent?.includes('otherRunningTasks'), false)

    const humanPills = [...host.querySelectorAll('.msg-human-pill')].filter((p) => p.textContent?.includes('人类排队长文'))
    assert.equal(humanPills.length, 1)
    const humanRow = humanPills[0]!.closest('.msg-human-row')!
    assert.ok(humanRow !== null && !humanRow.classList.contains('msg-human-row-external'))
    assert.equal(humanPills[0]!.classList.contains('msg-human-pill-collapsible'), false)
    assert.ok(humanPills[0]!.textContent?.includes('人人人'))
  })
})

test('HumanMessage: 所有来源和模式的待处理卡片在折叠、展开时使用统一灰色样式', async () => {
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
          id,
          submissionId: String(queuedInputs.length + 1),
          origin,
          mode,
          createdAt: 5,
          text: `${id}: ${long ? '完整消息'.repeat(200) : '简短消息'}`,
        })
      }
    }
  }
  try {
    for (const theme of ['light', 'dark'] as const) {
      document.documentElement.setAttribute('data-theme', theme)
      await withTimeline({ live: {
        conversationId: 1,
        text: '',
        tools: [],
        queuedInputs,
        updatedAt: 9,
      } }, async ({ host }) => {
        const palette = getComputedStyle(document.documentElement)
        const expectedBg = palette.getPropertyValue('--bg-subtle').trim()
        const expectedColor = palette.getPropertyValue('--fg-muted').trim()
        assert.ok(expectedBg && expectedColor)
        const pills = [...host.querySelectorAll<HTMLElement>('.msg-human-pill')]
        assert.equal(pills.length, queuedInputs.length)
        assert.equal(host.querySelectorAll('.msg-human-collapse-btn').length, 4)
        const assertMuted = (pill: HTMLElement): void => {
          const cs = getComputedStyle(pill)
          assert.equal(cs.backgroundColor, expectedBg)
          assert.equal(cs.color, expectedColor)
          assert.equal(cs.borderTopStyle, 'solid')
          assert.equal(cs.borderLeftStyle, 'solid')
          assert.equal(cs.borderTopWidth, '1px')
          assert.equal(cs.borderLeftWidth, '1px')
          assert.equal(cs.boxShadow, 'none')
          assert.equal(Number(cs.opacity || '1'), 1)
          assert.equal(cs.fontSize, '15px')
          const body = pill.querySelector('.msg-human-collapsed-text') ?? pill.querySelector('.msg-ai-body')
          assert.ok(body)
          assert.equal(getComputedStyle(body).color, expectedColor)
          assert.equal(getComputedStyle(body).fontSize, '15px')
        }
        for (const pill of pills) {
          assertMuted(pill)
          const toggle = pill.querySelector<HTMLButtonElement>('.msg-human-collapse-btn')
          if (toggle === null) continue
          assert.equal(toggle.getAttribute('aria-expanded'), 'false')
          await actClick(toggle)
          assert.equal(toggle.getAttribute('aria-expanded'), 'true')
          assertMuted(pill)
          await actClick(toggle)
          assert.equal(toggle.getAttribute('aria-expanded'), 'false')
          assertMuted(pill)
        }
      })
    }
  } finally {
    style.remove()
    if (originalTheme === null) document.documentElement.removeAttribute('data-theme')
    else document.documentElement.setAttribute('data-theme', originalTheme)
  }
})

test('ConversationTimeline: 暂停态点击丢弃仅调 withdraw 不进编辑；点击立即发送调用 continue', async () => {
  const origWithdraw = conversationsApi.withdraw
  const origContinue = conversationsApi.continue
  const withdraws: Array<{ id: number; submissionId: number | string }> = []
  const continues: number[] = []
  const editCalls: unknown[] = []
  conversationsApi.withdraw = (async (id, submissionId) => {
    withdraws.push({ id, submissionId })
    return { status: 'withdrawn' }
  }) as typeof conversationsApi.withdraw
  conversationsApi.continue = (async (id) => {
    continues.push(id)
    return { submissionId: 'cont-1' }
  }) as typeof conversationsApi.continue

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
  try {
    await withTimeline({
      conversation: makeConv({ status: 'idle' }),
      live,
      onRequestEdit: (t) => editCalls.push(t),
    }, async ({ host }) => {
      const discardBtns = host.querySelectorAll<HTMLButtonElement>('button[aria-label="Discard queued message"]')
      assert.equal(discardBtns.length, 2)
      await actClick(discardBtns[0]!)
      assert.deepEqual(withdraws, [{ id: 1, submissionId: 31 }])
      assert.equal(editCalls.length, 0)

      await actClick(discardBtns[1]!)
      assert.deepEqual(withdraws, [{ id: 1, submissionId: 31 }, { id: 1, submissionId: 32 }])
      assert.equal(editCalls.length, 0)

      const editBtns = host.querySelectorAll<HTMLButtonElement>('button[aria-label="Withdraw queue and edit"]')
      assert.equal(editBtns.length, 2)
      await actClick(editBtns[1]!)
      assert.deepEqual(withdraws, [
        { id: 1, submissionId: 31 },
        { id: 1, submissionId: 32 },
        { id: 1, submissionId: '32' },
      ])
      assert.deepEqual(editCalls, [{ text: '子代理汇报' }])

      await actClick(host.querySelector<HTMLButtonElement>('button[aria-label="Send the queued messages now"]')!)
      assert.deepEqual(continues, [1])
    })
  } finally {
    conversationsApi.withdraw = origWithdraw
    conversationsApi.continue = origContinue
  }
})

test('coalesceAdjacent: 相邻同类插件卡合并为一个卡片，不跨助手回合合并，并聚合大纲搜索文本与解除 containment', () => {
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
  assert.deepEqual(firstCard.entries?.map((x) => x.id), ['e1', 'e2'])
  assert.equal(items[2]!.kind === 'plugin-card' ? items[2]!.entries : 'bad', undefined)

  const outline = buildConversationOutline(items, {}, (_key, vars) => String(vars?.text ?? ''))
  const firstOutlineCard = outline.find((node) => node.kind === 'card' && node.entryId === 'e1')
  assert.ok(firstOutlineCard !== undefined && firstOutlineCard.kind === 'card')
  assert.ok(firstOutlineCard.searchText.includes('Alpha report') && firstOutlineCard.searchText.includes('Beta report'))

  assert.equal(
    resolveContainmentClass(firstCard, { releasedEntryIds: new Set(['e2']), containerWidthPx: 800 }, true),
    '',
  )
  assert.notEqual(resolveContainmentClass(firstCard, { releasedEntryIds: new Set(), containerWidthPx: 800 }, true), '')
})

test('HumanMessage & ConversationTimeline: 运行中 followUp（agent 与 human）均渲染转为插话按钮，steer 与 idle 暂停态不渲染，且排队项均支持编辑与丢弃', async () => {
  const origPromote = conversationsApi.promote
  const promotes: Array<{ id: number; submissionId: string | number }> = []
  conversationsApi.promote = async (id, submissionId) => {
    promotes.push({ id, submissionId })
    return { status: 'promoted' }
  }
  const baseConv = makeConv({ title: '测试转为插话', status: 'working' })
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
  try {
    await withTimeline({ conversation: baseConv, live }, async ({ host, renderConv }) => {
      const flushBtns = host.querySelectorAll<HTMLButtonElement>('button.msg-queued-promote-btn')
      assert.equal(flushBtns.length, 2)
      assert.equal(host.querySelectorAll('button[aria-label="Discard queued message"]').length, 3)
      assert.equal(host.querySelectorAll('button[aria-label="Withdraw queue and edit"]').length, 3)
      await actClick(flushBtns[0]!)
      await actClick(flushBtns[1]!)
      assert.deepEqual(promotes, [
        { id: 1, submissionId: 51 },
        { id: 1, submissionId: 53 },
      ])

      await renderConv({ ...baseConv, status: 'idle' })
      assert.equal(host.querySelectorAll('button.msg-queued-promote-btn').length, 0)
    })
  } finally {
    conversationsApi.promote = origPromote
  }
})

test('queuedInputs 携带 meta.renderer 时渲染为插件卡：支持 steer/followUp、转为插话、暂停横幅、containment 豁免、无闪烁转正与不提前合并', async () => {
  const origPromote = conversationsApi.promote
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
  seedPluginClientModule('ext:reports', 'index.tsx', {
    QueuedReportCard: (props: { entry: ConversationEntry }) => {
      const data = props.entry.data as { text?: string; meta?: { title?: string } } | undefined
      return e('div', { 'data-testid': 'queued-report-card' }, data?.meta?.title ?? data?.text ?? 'card')
    },
  })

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
  const qSteer = {
    id: 'req-steer',
    submissionId: '91',
    text: 'steer report raw',
    mode: 'steer' as const,
    origin: 'agent' as const,
    createdAt: 2,
    meta: { renderer: 'ext:queued-report', title: 'Steer Card' },
  }
  const qFollow1 = {
    id: 'req-fu-1',
    submissionId: '92',
    text: 'followup report 1',
    mode: 'followUp' as const,
    origin: 'agent' as const,
    createdAt: 3,
    meta: { renderer: 'ext:queued-report', title: 'FollowUp Card 1' },
  }
  const qFollow2 = {
    id: 'req-fu-2',
    submissionId: '93',
    text: 'followup report 2',
    mode: 'followUp' as const,
    origin: 'agent' as const,
    createdAt: 4,
    meta: { renderer: 'ext:queued-report', title: 'FollowUp Card 2' },
  }

  const queuedItems = buildTimelineItems([settledEntry], {
    live: { conversationId: 1, text: '', tools: [], updatedAt: 10, queuedInputs: [qSteer, qFollow1, qFollow2] },
    timelineRenderers: grouped.timelineRenderers,
  })
  assert.deepEqual(queuedItems.map((it) => it.kind), ['plugin-card', 'plugin-card', 'plugin-card', 'plugin-card'])
  assert.equal(queuedItems[0]!.key, 'card:id:req-settled')
  assert.equal(queuedItems[1]!.key, 'card:id:req-steer')
  if (queuedItems[1]!.kind === 'plugin-card') {
    assert.equal(queuedItems[1]!.queuedMode, 'steer')
    assert.equal(queuedItems[1]!.origin, 'agent')
    assert.equal(queuedItems[1]!.queuedSubmissionId, '91')
  }
  assert.equal(resolveContainmentClass(queuedItems[1]!, { releasedEntryIds: new Set() }, true), '')

  const settledSteer: ConversationEntry = {
    id: '81',
    kind: 'helmx.input',
    data: { id: 'req-steer', text: qSteer.text, origin: 'agent', createdAt: 2, meta: qSteer.meta },
  }
  assert.equal(
    buildTimelineItems([settledEntry, settledSteer], { timelineRenderers: grouped.timelineRenderers }).length,
    1,
  )
  assert.equal(
    buildTimelineItems([settledSteer], { timelineRenderers: grouped.timelineRenderers })[0]!.key,
    queuedItems[1]!.key,
  )

  const baseConv = makeConv({ title: '测试排队卡片', status: 'working' })
  try {
    await withTimeline(
      {
        conversation: baseConv,
        live: { conversationId: 1, text: '', tools: [], updatedAt: 10, queuedInputs: [qSteer, qFollow1] },
        storeOpts: {
          uiContributions: rendererUi,
          plugins: [makePlugin({
            id: 'ext:reports',
            name: 'Reports',
            version: '0.1.0',
            status: 'active',
            clientHashes: { 'index.tsx': 'seeded' },
          })],
        },
      },
      async ({ host, store, renderConv }) => {
        assert.equal(host.querySelectorAll('.timeline-plugin-card-queued').length, 2)
        assert.equal(host.querySelectorAll('[data-testid="queued-report-card"]').length, 2)
        assert.equal(host.querySelectorAll('.msg-human-pill').length, 0)
        assert.match(host.textContent ?? '', /Steer · injected at the next step boundary/)
        assert.match(host.textContent ?? '', /Queued · sent after the current turn ends/)

        const flushBtns = host.querySelectorAll<HTMLButtonElement>('button.msg-queued-promote-btn')
        assert.equal(flushBtns.length, 1)
        await actClick(flushBtns[0]!)
        assert.deepEqual(promotes, [{ id: 1, submissionId: 92 }])

        await renderConv({ ...baseConv, status: 'idle' })
        assert.match(host.textContent ?? '', /Paused with 2 queued message\(s\)\./)
        assert.equal(host.querySelectorAll('button.msg-queued-promote-btn').length, 0)

        act(() => {
          store.updateLive((prev) => ({
            ...prev,
            plugins: prev.plugins.map((p) => (p.id === 'ext:reports' ? {
              ...p,
              enabled: false,
              status: 'disabled' as const,
            } : p)),
            uiContributions: [],
          }))
        })
        await flushAct()
        assert.equal(host.querySelectorAll('[data-testid="queued-report-card"]').length, 0)
        assert.equal(host.querySelectorAll('.msg-human-pill').length, 2)
      },
    )
  } finally {
    conversationsApi.promote = origPromote
    resetPluginClientCache()
  }
})

test('ConversationPane: 运行中人类排队消息与子代理插件卡仅在时间线按序呈现（无输入框队列栏），支持转为插话/撤回并编辑/取消，暂停态保留 QueuedIdleNotice', async () => {
  const origPromote = conversationsApi.promote
  const origWithdraw = conversationsApi.withdraw
  const origContinue = conversationsApi.continue
  const promotes: Array<{ id: number; submissionId: string | number }> = []
  const withdraws: Array<{ id: number; submissionId: string | number }> = []
  const continues: number[] = []
  conversationsApi.promote = async (id, submissionId) => {
    promotes.push({ id, submissionId })
    return { status: 'promoted' }
  }
  conversationsApi.withdraw = async (id, submissionId) => {
    withdraws.push({ id, submissionId })
    return { status: 'withdrawn' }
  }
  conversationsApi.continue = async (id) => {
    continues.push(id)
    return { submissionId: 'cont-pane-1' }
  }

  const rendererUi: PluginUiContribution[] = [
    {
      pluginId: 'ext:reports',
      surface: 'timeline.renderer',
      spec: {
        id: 'pane-queued-report-card',
        kinds: ['helmx.input'],
        matchMeta: { renderer: 'ext:pane-queued-report' },
        client: { module: 'index.tsx', export: 'PaneQueuedReportCard' },
      },
    },
  ]
  seedPluginClientModule('ext:reports', 'index.tsx', {
    PaneQueuedReportCard: (props: { entry: ConversationEntry }) => {
      const data = props.entry.data as { text?: string; meta?: { title?: string } } | undefined
      return e('div', { 'data-testid': 'pane-queued-report-card' }, data?.meta?.title ?? data?.text ?? 'card')
    },
  })

  const workingConv = makeConv({ title: '时间线唯一排队表达', status: 'working' })
  const live: ConversationLive = {
    conversationId: 1,
    text: '',
    tools: [],
    updatedAt: 40,
    queuedInputs: [
      { id: 'pane-q-human-1', submissionId: '701', text: '人类排队跟进消息', mode: 'followUp', origin: 'human', createdAt: 10 },
      {
        id: 'pane-q-agent-card',
        submissionId: '702',
        text: '子代理完成汇报',
        mode: 'followUp',
        origin: 'agent',
        createdAt: 20,
        meta: { renderer: 'ext:pane-queued-report', title: 'Subagent Report Card' },
      },
      { id: 'pane-q-human-2', submissionId: '703', text: '待取消排队消息', mode: 'steer', origin: 'human', createdAt: 30 },
    ],
  }
  const store = makeTestStore({
    conversations: [workingConv],
    conversationDetails: {
      1: {
        ...workingConv,
        entries: [{ id: '1', kind: 'helmx.input', data: { text: '初始任务', origin: 'human' } }],
      },
    },
    conversationLives: { 1: live },
    uiContributions: rendererUi,
    plugins: [
      makePlugin({
        id: 'ext:reports',
        name: 'Reports',
        version: '0.1.0',
        status: 'active',
        clientHashes: { 'index.tsx': 'seeded' },
      }),
    ],
    primaryTarget: { kind: 'conversation', conversationId: 1 },
  })

  try {
    await withMountedRoot(
      e(HostStoreProviders, { value: store }, e(TooltipProvider, null, e(ConversationPane, { conversationId: 1 }))),
      async ({ host }) => {
        await waitForComposerEditor(host)
        await flushAct()

        // 输入框上方不渲染重复待发送队列栏
        assert.ok(host.querySelector('.composer-queue-bar') === null)

        // 时间线主线按先后顺序呈现人类 followUp、子代理插件卡与后续排队消息
        const orderedQueued = [...host.querySelectorAll<HTMLElement>('.msg-human-pill-queued, [data-testid="pane-queued-report-card"]')]
        assert.equal(orderedQueued.length, 3)
        assert.ok(orderedQueued[0]!.textContent?.includes('人类排队跟进消息'))
        assert.ok(orderedQueued[1]!.textContent?.includes('Subagent Report Card'))
        assert.ok(orderedQueued[2]!.textContent?.includes('待取消排队消息'))

        // 人类 followUp 排队消息支持转为插话与撤回并编辑（回填输入框）
        const humanFollowRow = orderedQueued[0]!.closest('.msg-human-row')!
        const promoteBtn = humanFollowRow.querySelector<HTMLButtonElement>('button.msg-queued-promote-btn')!
        assert.ok(promoteBtn !== null)
        await actClick(promoteBtn)
        assert.deepEqual(promotes, [{ id: 1, submissionId: 701 }])

        const editBtn = humanFollowRow.querySelector<HTMLButtonElement>('button[aria-label="Withdraw queue and edit"]')!
        assert.ok(editBtn !== null)
        await actClick(editBtn)
        await flushAct()
        assert.ok(withdraws.some((w) => w.id === 1 && String(w.submissionId) === '701'))
        assert.equal(readComposerText(findVisibleComposerEditor(host)!), '人类排队跟进消息')

        // 人类排队消息支持取消/丢弃
        const humanSteerRow = orderedQueued[2]!.closest('.msg-human-row')!
        assert.ok(humanSteerRow.querySelector('button.msg-queued-promote-btn') === null)
        const discardBtn = humanSteerRow.querySelector<HTMLButtonElement>('button[aria-label="Discard queued message"]')!
        assert.ok(discardBtn !== null)
        await actClick(discardBtn)
        assert.ok(withdraws.some((w) => w.id === 1 && String(w.submissionId) === '703'))

        // 暂停态保留时间线 QueuedIdleNotice 且仍无输入框队列栏、隐藏转为插话按钮
        act(() => {
          store.updateLive((prev) => ({
            ...prev,
            conversations: prev.conversations.map((c) => (c.id === 1 ? { ...c, status: 'idle' as const } : c)),
          }))
        })
        await flushAct()
        assert.ok(host.querySelector('.composer-queue-bar') === null)
        assert.equal(host.querySelectorAll('button.msg-queued-promote-btn').length, 0)
        assert.match(host.textContent ?? '', /Paused with 3 queued message\(s\)\./)
        const sendNowBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Send the queued messages now"]')!
        assert.ok(sendNowBtn !== null)
        await actClick(sendNowBtn)
        assert.deepEqual(continues, [1])
      },
    )
  } finally {
    conversationsApi.promote = origPromote
    conversationsApi.withdraw = origWithdraw
    conversationsApi.continue = origContinue
    resetPluginClientCache()
  }
})
