/**
 * 宿主通用时间线插件接管与 queued 长文本折叠测试。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { TimelineDetailRow } from '@helmx/ui'
import { usePluginContext } from '@helmx/plugin-client'
import type { ConversationEntry, ConversationLive, ConversationSummary, PluginUiContribution, ToolViewProps } from '@helmx/protocol'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { groupUiContributions } from '../src/lib/types.js'
import { resetPluginClientCache, seedPluginClientModule } from '../src/lib/plugin-client.js'
import { buildTimelineItems } from '../src/conversation/timeline-model.js'
import { queuedAgentTextCollapse } from '../src/conversation/timeline-input.js'
import { buildConversationOutline } from '../src/conversation/outline-model.js'
import { resolveContainmentClass } from '../src/conversation/timeline-containment-model.js'
import { ConversationPane } from '../src/conversation/ConversationPane.js'
import { TimelineFixture as ConversationTimeline } from './helpers/timeline-fixture.js'
import { conversationsApi } from '../src/lib/api.js'
import { findVisibleComposerEditor, readComposerText, waitForComposerEditor } from './helpers/composer-editor-harness.js'
import { actClick, actKey, buttonByText, flushAct, mustQuery, waitForCondition, withMockClipboard, type MountedDomRoot } from './helpers/dom-harness.js'
import { makeConversation, makePlugin } from './helpers/fixtures.js'
import { withStoreRoot } from './helpers/host-store.js'
import { readHostStyles } from './helpers/host-styles.js'
import { makeTestStore, type TestStoreOverrides } from './helpers/store.js'

const e = React.createElement
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, React })

const makeConv = (overrides: Partial<ConversationSummary> = {}) =>
  makeConversation(1, { title: '测试会话', cwd: '/tmp', model: 'faux/faux-1', thinkingLevel: 'off', createdAt: 1, updatedAt: 1, ...overrides })

const makeLive = (queuedInputs: NonNullable<ConversationLive['queuedInputs']>, updatedAt = 10): ConversationLive => ({
  conversationId: 1, text: '', tools: [], updatedAt, queuedInputs,
})

const makeRendererUi = (pluginId: string, id: string, renderer: string, exportName: string, extra: Record<string, unknown> = {}): PluginUiContribution => ({
  pluginId, surface: 'timeline.renderer', spec: { id, matchMeta: { renderer }, client: { module: 'index.tsx', export: exportName }, ...extra },
})

const seedCard = (exportName: string, testId: string) => seedPluginClientModule('ext:reports', 'index.tsx', {
  [exportName]: (props: { entry: ConversationEntry }) => {
    const data = props.entry.data as { text?: string; meta?: { title?: string } } | undefined
    return e('div', { 'data-testid': testId }, data?.meta?.title ?? data?.text ?? 'card')
  },
})

async function withStubbedQueueApi<T>(fn: (calls: { promotes: Array<{ id: number; submissionId: number }>; withdraws: Array<{ id: number; submissionId: number }>; continues: number[] }) => Promise<T>): Promise<T> {
  const orig = { promote: conversationsApi.promote, withdraw: conversationsApi.withdraw, continue: conversationsApi.continue }
  const calls = { promotes: [] as Array<{ id: number; submissionId: number }>, withdraws: [] as Array<{ id: number; submissionId: number }>, continues: [] as number[] }
  conversationsApi.promote = async (id, submissionId) => { calls.promotes.push({ id, submissionId }); return { status: 'promoted' } }
  conversationsApi.withdraw = (async (id, submissionId) => { calls.withdraws.push({ id, submissionId }); return { status: 'withdrawn' } }) as typeof conversationsApi.withdraw
  conversationsApi.continue = (async (id) => { calls.continues.push(id); return { status: 'accepted', submissionId: 1 } }) as typeof conversationsApi.continue
  try { return await fn(calls) } finally { Object.assign(conversationsApi, orig) }
}

async function withTimeline(
  opts: { conversation?: ConversationSummary; live?: ConversationLive; entries?: ConversationEntry[]; storeOpts?: TestStoreOverrides; onRequestEdit?: (t: unknown) => void },
  fn: (ctx: MountedDomRoot & { store: ReturnType<typeof makeTestStore>; renderConv: (c: ConversationSummary, live?: ConversationLive | null) => Promise<void> }) => Promise<void>,
) {
  const entries = opts.entries ?? []
  const conversation = opts.conversation ?? makeConv({ status: opts.live ? 'working' : 'idle' })
  const store = makeTestStore({ conversations: [conversation], conversationDetails: { [conversation.id]: { ...conversation, entries } }, ...opts.storeOpts })
  const makeEl = (c: ConversationSummary, l?: ConversationLive | null) => e(ConversationTimeline, { conversation: c, detailEntries: entries, ...((l === undefined ? opts.live : l) ? { live: l === undefined ? opts.live! : l! } : {}), onRequestEdit: opts.onRequestEdit ?? (() => {}) })
  await withStoreRoot(store, makeEl(conversation), async (m) => { await flushAct(); await fn({ ...m, store, renderConv: (c, l) => m.rerender(makeEl(c, l)) }) })
}

test('宿主派发、queuedAgentTextCollapse 与 coalesceAdjacent 纯模型契约', () => {
  const renderers = groupUiContributions([makeRendererUi('sample:report', 'sample-report', 'sample:report-card', 'SampleReportCard', { kinds: ['helmx.input'] })]).timelineRenderers
  assert.ok(renderers.length === 1 && renderers[0]!.pluginId === 'sample:report')
  const dispatched = buildTimelineItems([
    { id: 51, kind: 'helmx.input', data: { id: 'sample:report:1', text: '后台任务已结算', origin: 'agent', createdAt: 100, meta: { renderer: 'sample:report-card' } } },
    { id: 52, kind: 'helmx.input', data: { text: '普通输入', origin: 'human' } },
  ], { timelineRenderers: renderers })
  assert.ok(dispatched[0]!.kind === 'plugin-card' && dispatched[0]!.renderer.pluginId === 'sample:report' && dispatched[0]!.entryId === 51 && dispatched[1]!.kind === 'human')

  const truncItems = buildTimelineItems([], {
    timelineRenderers: renderers,
    live: { conversationId: 1, text: '', tools: [], updatedAt: 1, queuedInputs: [
      { id: 'big-card', submissionId: 91, text: 'x'.repeat(1025), mode: 'steer', origin: 'agent', createdAt: 5, truncated: true, meta: { renderer: 'sample:report-card' } },
      { id: 'big-human', submissionId: 92, text: 'y'.repeat(1025), mode: 'followUp', origin: 'human', createdAt: 6, truncated: true },
      { id: 'small', submissionId: 93, text: 'small', mode: 'steer', origin: 'human', createdAt: 7 },
    ] },
  })
  assert.ok(truncItems[0]!.kind === 'plugin-card' && truncItems[0]!.queuedTruncated === true && truncItems[0]!.queuedSubmissionId === 91)
  assert.ok(truncItems[1]!.kind === 'human' && truncItems[1]!.queuedTruncated === true && truncItems[1]!.queuedSubmissionId === 92)
  assert.ok(truncItems[2]!.kind === 'human' && truncItems[2]!.queuedTruncated === undefined)

  assert.ok(!queuedAgentTextCollapse('短文本').collapsed && !queuedAgentTextCollapse('a'.repeat(600)).collapsed)
  const long = queuedAgentTextCollapse(`引导语\n${'a'.repeat(700)}`)
  assert.ok(long.collapsed && long.preview.endsWith('…') && queuedAgentTextCollapse(Array.from({ length: 10 }, (_, i) => `行${i}`).join('\n')).collapsed)

  const grouped = groupUiContributions([
    makeRendererUi('ext:reports', 'coalesced-report', 'ext:coalesced-report', 'Card', { coalesceAdjacent: true }),
    makeRendererUi('ext:reports', 'plain-report', 'ext:plain-report', 'Card'),
  ])
  const report = (id: number, renderer: string, text: string): ConversationEntry => ({ id, kind: 'helmx.input', data: { origin: 'agent', text, meta: { renderer } } })
  const items = buildTimelineItems([
    report(1, 'ext:coalesced-report', 'Alpha report'), report(2, 'ext:coalesced-report', 'Beta report'),
    { id: 3, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text: 'Coordinator reply' }] }] },
    report(4, 'ext:coalesced-report', 'Gamma report'), report(5, 'ext:plain-report', 'Plain one'), report(6, 'ext:plain-report', 'Plain two'),
  ], { timelineRenderers: grouped.timelineRenderers })
  assert.deepEqual(items.map((it) => it.kind), ['plugin-card', 'assistant', 'plugin-card', 'plugin-card', 'plugin-card'])
  const firstCard = items[0]!
  assert.ok(firstCard.kind === 'plugin-card' && items[2]!.kind === 'plugin-card' && items[2]!.entries === undefined)
  assert.deepEqual(firstCard.entries?.map((x) => x.id), [1, 2])

  const outlineCard = buildConversationOutline(items, {}, (_k, vars) => String(vars?.text ?? '')).find((n) => n.kind === 'card' && n.entryId === '1')
  assert.ok(outlineCard?.kind === 'card' && outlineCard.searchText.includes('Alpha report') && outlineCard.searchText.includes('Beta report'))
  assert.equal(resolveContainmentClass(firstCard, { releasedEntryIds: new Set(['2']), containerWidthPx: 800 }, true), '')
  assert.notEqual(resolveContainmentClass(firstCard, { releasedEntryIds: new Set(), containerWidthPx: 800 }, true), '')
})

test('HumanMessage: 排队 agent 长文折叠可展开收起，复制入口保留；human 不折叠；统一灰色样式', async () => {
  const reportText = `后台子代理任务已结算。\n${JSON.stringify({ runId: 'wf_q', status: 'completed', result: 'x'.repeat(700), otherRunningTasks: [] })}`
  await withTimeline({ live: makeLive([
    { id: 'fu-agent', submissionId: 30, text: reportText, mode: 'followUp', origin: 'agent', createdAt: 5 },
    { id: 'fu-human', submissionId: 31, text: `人类排队长文：${'人'.repeat(700)}`, mode: 'followUp', origin: 'human', createdAt: 6 },
  ], 9) }, async ({ host }) => {
    const agentPill = mustQuery(host, '.msg-human-pill-collapsible')
    const agentRow = agentPill.closest('.msg-human-row')!
    assert.ok(agentRow.classList.contains('msg-human-row-external') && agentPill.classList.contains('msg-human-pill') && agentPill.classList.contains('msg-human-pill-queued') && agentRow.querySelector('.msg-origin-tag') !== null && agentRow.querySelector('.msg-human-footer') !== null)
    assert.match(agentPill.querySelector('.msg-human-collapsed-text')?.textContent ?? '', /后台子代理任务已结算/)
    assert.equal(agentPill.textContent?.includes('otherRunningTasks'), false)

    const expand = buttonByText(host, 'Expand full text')!
    assert.ok(expand.getAttribute('aria-expanded') === 'false' && document.getElementById(expand.getAttribute('aria-controls')!))
    expand.focus(); await actClick(expand)
    assert.ok(expand.isConnected && document.activeElement === expand)
    const openPill = mustQuery(host, '.msg-human-pill-collapsible')
    assert.ok(openPill.textContent?.includes('otherRunningTasks') && !openPill.textContent?.includes('Expand full text'))

    const collapse = buttonByText(host, /^Collapse$/)!
    assert.equal(collapse.getAttribute('aria-expanded'), 'true')
    await actClick(collapse)
    assert.ok(document.activeElement === expand && !host.querySelector('.msg-human-pill-collapsible')?.textContent?.includes('otherRunningTasks'))

    const humanPills = [...host.querySelectorAll('.msg-human-pill')].filter((p) => p.textContent?.includes('人类排队长文'))
    assert.ok(humanPills.length === 1 && !humanPills[0]!.closest('.msg-human-row')!.classList.contains('msg-human-row-external') && !humanPills[0]!.classList.contains('msg-human-pill-collapsible') && humanPills[0]!.textContent?.includes('人人人'))
  })

  // Unified muted grey style across all origins x modes x lengths in light & dark themes
  const style = document.createElement('style'); style.textContent = readHostStyles(); document.head.appendChild(style)
  const origTheme = document.documentElement.getAttribute('data-theme')
  const queuedInputs: NonNullable<ConversationLive['queuedInputs']> = []
  for (const origin of ['human', 'agent', 'trigger'] as const) {
    for (const mode of ['steer', 'followUp'] as const) {
      for (const long of [false, true]) {
        const id = `${origin}-${mode}-${long ? 'long' : 'short'}`
        queuedInputs.push({ id, submissionId: queuedInputs.length + 1, origin, mode, createdAt: 5, text: `${id}: ${long ? '完整消息'.repeat(200) : '简短消息'}` })
      }
    }
  }
  try {
    for (const theme of ['light', 'dark'] as const) {
      document.documentElement.setAttribute('data-theme', theme)
      await withTimeline({ live: makeLive(queuedInputs, 9) }, async ({ host }) => {
        const palette = getComputedStyle(document.documentElement)
        const [bg, fg] = [palette.getPropertyValue('--bg-subtle').trim(), palette.getPropertyValue('--fg-muted').trim()]
        assert.ok(bg && fg)
        const pills = [...host.querySelectorAll<HTMLElement>('.msg-human-pill')]
        assert.ok(pills.length === queuedInputs.length && host.querySelectorAll('.msg-human-collapse-btn').length === 4)
        const assertMuted = (pill: HTMLElement) => {
          const cs = getComputedStyle(pill)
          assert.ok(cs.backgroundColor === bg && cs.color === fg && cs.borderTopStyle === 'solid' && cs.borderLeftStyle === 'solid' && cs.borderTopWidth === '1px' && cs.borderLeftWidth === '1px' && cs.boxShadow === 'none' && Number(cs.opacity || '1') === 1 && cs.fontSize === '15px')
          const body = pill.querySelector('.msg-human-collapsed-text') ?? pill.querySelector('.msg-ai-body')!
          assert.ok(getComputedStyle(body).color === fg && getComputedStyle(body).fontSize === '15px')
        }
        for (const pill of pills) {
          assertMuted(pill)
          const toggle = pill.querySelector<HTMLButtonElement>('.msg-human-collapse-btn')
          if (!toggle) continue
          assert.equal(toggle.getAttribute('aria-expanded'), 'false')
          await actClick(toggle); assert.equal(toggle.getAttribute('aria-expanded'), 'true'); assertMuted(pill)
          await actClick(toggle); assert.equal(toggle.getAttribute('aria-expanded'), 'false'); assertMuted(pill)
        }
      })
    }
  } finally {
    style.remove()
    if (origTheme === null) document.documentElement.removeAttribute('data-theme')
    else document.documentElement.setAttribute('data-theme', origTheme)
  }
})

test('ConversationTimeline: 暂停态丢弃/编辑/立即发送与运行中 followUp 转为插话契约', async () => {
  await withStubbedQueueApi(async ({ promotes, withdraws, continues }) => {
    const editCalls: unknown[] = []
    await withTimeline({
      conversation: makeConv({ status: 'idle' }), onRequestEdit: (t) => editCalls.push(t),
      live: makeLive([{ id: 'q-human', submissionId: 31, text: '人类排队消息', mode: 'steer', origin: 'human', createdAt: 5 }, { id: 'q-agent', submissionId: 32, text: '子代理汇报', mode: 'steer', origin: 'agent', createdAt: 6 }], 9),
    }, async ({ host }) => {
      const discardBtns = host.querySelectorAll<HTMLButtonElement>('button[aria-label="Discard queued message"]')
      assert.equal(discardBtns.length, 2)
      await actClick(discardBtns[0]!); await actClick(discardBtns[1]!)
      assert.deepEqual(withdraws, [{ id: 1, submissionId: 31 }, { id: 1, submissionId: 32 }])
      assert.equal(editCalls.length, 0)
      const editBtns = host.querySelectorAll<HTMLButtonElement>('button[aria-label="Withdraw queue and edit"]')
      assert.equal(editBtns.length, 2); await actClick(editBtns[1]!)
      assert.deepEqual(withdraws[2], { id: 1, submissionId: 32 }); assert.deepEqual(editCalls, [{ text: '子代理汇报', withdrawn: { groups: [], independent: true } }])
      await actClick(mustQuery<HTMLButtonElement>(host, 'button[aria-label="Send the queued messages now"]'))
      assert.deepEqual(continues, [1])
    })

    const baseConv = makeConv({ title: '测试转为插话', status: 'working' })
    await withTimeline({
      conversation: baseConv,
      live: makeLive([
        { id: 'q-fu-agent', submissionId: 51, text: 'agent 排队汇报', mode: 'followUp', origin: 'agent', createdAt: 5 },
        { id: 'q-st-agent', submissionId: 52, text: 'agent 已 steer', mode: 'steer', origin: 'agent', createdAt: 6 },
        { id: 'q-fu-human', submissionId: 53, text: 'human 排队消息', mode: 'followUp', origin: 'human', createdAt: 7 },
      ]),
    }, async ({ host, renderConv }) => {
      const flushBtns = host.querySelectorAll<HTMLButtonElement>('button.msg-queued-promote-btn')
      assert.ok(flushBtns.length === 2 && host.querySelectorAll('button[aria-label="Discard queued message"]').length === 3 && host.querySelectorAll('button[aria-label="Withdraw queue and edit"]').length === 3)
      await actClick(flushBtns[0]!); await actClick(flushBtns[1]!)
      assert.deepEqual(promotes, [{ id: 1, submissionId: 51 }, { id: 1, submissionId: 53 }])
      await renderConv({ ...baseConv, status: 'idle' })
      assert.equal(host.querySelectorAll('button.msg-queued-promote-btn').length, 0)
    })
  })
})

test('静默审核保留已完成答复和用户排队，允许撤回，回到前台才允许提升', async () => {
  const conversation = makeConv({ status: 'working', quiet: true })
  const live = makeLive([
    { id: 'first', submissionId: 81, text: '用户跟进', mode: 'followUp', origin: 'human', createdAt: 10 },
    { id: 'next', submissionId: 82, text: '继续验证', mode: 'followUp', origin: 'human', createdAt: 11 },
  ])
  const store = makeTestStore({ conversations: [conversation], conversationLives: { 1: live },
    conversationDetails: { 1: { ...conversation, entries: [reply(1, '前台答复')] } }, primaryTarget: { kind: 'conversation', conversationId: 1 } })
  await withStubbedQueueApi(async ({ promotes, withdraws }) => {
    await withStoreRoot(store, e(ConversationPane, { conversationId: 1 }), async ({ host }) => {
      const editor = await waitForComposerEditor(host)
      assert.ok(host.querySelector('.msg-ai-footer'))
      assert.deepEqual([...host.querySelectorAll('.msg-human-pill-queued')].map(el => el.textContent), ['用户跟进', '继续验证'])
      assert.match(host.querySelector('.msg-queued-head')!.textContent!, /Queued · sent after the current turn ends/)
      assert.ok(!host.querySelector('.msg-queued-promote-btn'))
      await actClick(mustQuery(host, 'button[aria-label="Withdraw queue and edit"]'))
      await flushAct()
      assert.deepEqual(withdraws, [{ id: 1, submissionId: 81 }])
      assert.equal(readComposerText(editor), '用户跟进')
      assert.ok(!host.querySelector('.composer-steer-action'))
      assert.deepEqual(promotes, [])
      act(() => store.updateLive(prev => ({ ...prev, conversations: [makeConv({ status: 'working' })],
        conversationLives: { 1: makeLive(live.queuedInputs!.slice(1), 12) } })))
      await flushAct()
      assert.ok(host.querySelector('.composer-steer-action'))
      await actClick(mustQuery(host, 'button.msg-queued-promote-btn'))
      assert.deepEqual(promotes, [{ id: 1, submissionId: 82 }])
    }, { tooltip: true })
  })
})

test('超限排队预览按 submissionId 读取完整内容后再渲染卡片与消息；非超限零请求；迟到响应不覆盖已落地条目', async () => {
  const rendererUi = [makeRendererUi('ext:reports', 'full-report-card', 'ext:full-report', 'FullReportCard', { kinds: ['helmx.input'] })]
  seedCard('FullReportCard', 'full-report-card')
  const reportsPlugin = makePlugin({ id: 'ext:reports', name: 'Reports', version: '0.1.0', status: 'active', clientHashes: { 'index.tsx': 'seeded' } })
  const calls: Array<{ id: number; submissionId: number }> = []
  const orig = conversationsApi.getQueuedInput
  conversationsApi.getQueuedInput = (async (id, submissionId) => {
    calls.push({ id, submissionId })
    if (submissionId === 91) return { conversationId: id, submissionId, mode: 'steer', input: { id: 'big-card', text: '完整卡片正文', origin: 'agent', createdAt: 5, meta: { renderer: 'ext:full-report', title: '完整卡片标题' } } }
    if (submissionId === 92) return { conversationId: id, submissionId, mode: 'followUp', input: { id: 'big-human', text: '完整人类长文', origin: 'human', createdAt: 6, references: [{ provider: 'files', id: 'f1', label: 'notes.md' }] } }
    return null
  }) as typeof conversationsApi.getQueuedInput
  try {
    const baseConv = makeConv({ status: 'working' })
    const live = { conversationId: 1, text: '', tools: [], updatedAt: 9, queuedInputs: [
      { id: 'big-card', submissionId: 91, text: 'x'.repeat(1025), mode: 'steer' as const, origin: 'agent' as const, createdAt: 5, truncated: true as const, meta: { renderer: 'ext:full-report' } },
      { id: 'big-human', submissionId: 92, text: 'y'.repeat(1025), mode: 'followUp' as const, origin: 'human' as const, createdAt: 6, truncated: true as const },
      { id: 'small', submissionId: 93, text: 'small', mode: 'steer' as const, origin: 'human' as const, createdAt: 7 },
    ] }
    await withTimeline({ conversation: baseConv, live, storeOpts: { uiContributions: rendererUi, plugins: [reportsPlugin] } }, async ({ host, renderConv }) => {
      await waitForCondition(() => host.querySelector('[data-testid="full-report-card"]')?.textContent === '完整卡片标题')
      // 完整就绪前只显示预览态；就绪后卡片拿到完整 meta 与正文，人类消息拿到完整正文与引用
      assert.match(host.textContent ?? '', /完整人类长文/)
      assert.match(host.textContent ?? '', /notes\.md/)
      assert.doesNotMatch(host.textContent ?? '', /yyyyyyyy/)
      assert.ok(host.querySelectorAll('[data-testid="full-report-card"]').length === 1)
      // 仅两条超限项各请求一次；非超限 'small' 零请求
      assert.deepEqual(calls.map((c) => c.submissionId).sort(), [91, 92])
      // 同一提交重渲染不重复请求（缓存）
      await renderConv({ ...baseConv, status: 'working' })
      assert.equal(calls.length, 2)
      // 排队项离开时间线后以落地条目为准：迟到/再次读取不得把排队快照写回历史
      await renderConv({ ...baseConv, status: 'idle' }, null)
      assert.equal(host.querySelectorAll('[data-testid="full-report-card"]').length, 0)
      assert.equal(calls.length, 2)
    })
  } finally { conversationsApi.getQueuedInput = orig }
})

test('queuedInputs 插件卡渲染（含禁用回退）与 ConversationPane 时间线唯一排队表达', async () => {
  const rendererUi = [makeRendererUi('ext:reports', 'queued-report-card', 'ext:queued-report', 'QueuedReportCard', { kinds: ['helmx.input'], coalesceAdjacent: true })]
  const grouped = groupUiContributions(rendererUi)
  seedCard('QueuedReportCard', 'queued-report-card')

  const settledEntry: ConversationEntry = { id: 80, kind: 'helmx.input', data: { id: 'req-settled', text: 'settled report', origin: 'agent', createdAt: 1, meta: { renderer: 'ext:queued-report', title: 'Settled Card' } } }
  const qSteer = { id: 'req-steer', submissionId: 91, text: 'steer report raw', mode: 'steer' as const, origin: 'agent' as const, createdAt: 2, meta: { renderer: 'ext:queued-report', title: 'Steer Card' } }
  const qFollow1 = { id: 'req-fu-1', submissionId: 92, text: 'followup report 1', mode: 'followUp' as const, origin: 'agent' as const, createdAt: 3, meta: { renderer: 'ext:queued-report', title: 'FollowUp Card 1' } }
  const qFollow2 = { id: 'req-fu-2', submissionId: 93, text: 'followup report 2', mode: 'followUp' as const, origin: 'agent' as const, createdAt: 4, meta: { renderer: 'ext:queued-report', title: 'FollowUp Card 2' } }

  const queuedItems = buildTimelineItems([settledEntry], { live: makeLive([qSteer, qFollow1, qFollow2]), timelineRenderers: grouped.timelineRenderers })
  assert.deepEqual(queuedItems.map((it) => it.kind), ['plugin-card', 'plugin-card', 'plugin-card', 'plugin-card'])
  assert.ok(queuedItems[0]!.key === 'card:id:req-settled' && queuedItems[1]!.key === 'card:id:req-steer' && queuedItems[1]!.kind === 'plugin-card' && queuedItems[1]!.queuedMode === 'steer' && queuedItems[1]!.origin === 'agent' && queuedItems[1]!.queuedSubmissionId === 91)
  assert.equal(resolveContainmentClass(queuedItems[1]!, { releasedEntryIds: new Set() }, true), '')
  const settledSteer: ConversationEntry = { id: 81, kind: 'helmx.input', data: { id: 'req-steer', text: qSteer.text, origin: 'agent', createdAt: 2, meta: qSteer.meta } }
  assert.ok(buildTimelineItems([settledEntry, settledSteer], { timelineRenderers: grouped.timelineRenderers }).length === 1 && buildTimelineItems([settledSteer], { timelineRenderers: grouped.timelineRenderers })[0]!.key === queuedItems[1]!.key)

  const reportsPlugin = makePlugin({ id: 'ext:reports', name: 'Reports', version: '0.1.0', status: 'active', clientHashes: { 'index.tsx': 'seeded' } })
  try {
    await withStubbedQueueApi(async ({ promotes }) => {
      const baseConv = makeConv({ title: '测试排队卡片', status: 'working' })
      await withTimeline({ conversation: baseConv, live: makeLive([qSteer, qFollow1]), storeOpts: { uiContributions: rendererUi, plugins: [reportsPlugin] } }, async ({ host, store, renderConv }) => {
        assert.ok(host.querySelectorAll('.timeline-plugin-card-queued').length === 2 && host.querySelectorAll('[data-testid="queued-report-card"]').length === 2 && host.querySelectorAll('.msg-human-pill').length === 0)
        assert.match(host.textContent ?? '', /Steer · injected at the next step boundary/)
        assert.match(host.textContent ?? '', /Queued · sent after the current turn ends/)
        const flushBtns = host.querySelectorAll<HTMLButtonElement>('button.msg-queued-promote-btn')
        assert.equal(flushBtns.length, 1); await actClick(flushBtns[0]!); assert.deepEqual(promotes, [{ id: 1, submissionId: 92 }])

        await renderConv({ ...baseConv, status: 'idle' })
        assert.match(host.textContent ?? '', /Paused with 2 queued message\(s\)\./)
        assert.equal(host.querySelectorAll('button.msg-queued-promote-btn').length, 0)

        act(() => { store.updateLive((prev) => ({ ...prev, plugins: prev.plugins.map((p) => (p.id === 'ext:reports' ? { ...p, enabled: false, status: 'disabled' as const } : p)), uiContributions: [] })) })
        await flushAct()
        assert.ok(host.querySelectorAll('[data-testid="queued-report-card"]').length === 0 && host.querySelectorAll('.msg-human-pill').length === 2)
      })
    })

    // ConversationPane integration
    resetPluginClientCache()
    const paneUi = [makeRendererUi('ext:reports', 'pane-queued-report-card', 'ext:pane-queued-report', 'PaneQueuedReportCard', { kinds: ['helmx.input'] })]
    seedCard('PaneQueuedReportCard', 'pane-queued-report-card')
    const workingConv = makeConv({ title: '时间线唯一排队表达', status: 'working' })
    const store = makeTestStore({
      conversations: [workingConv],
      conversationDetails: { 1: { ...workingConv, entries: [{ id: 1, kind: 'helmx.input', data: { text: '初始任务', origin: 'human' } }] } },
      conversationLives: { 1: makeLive([
        { id: 'pane-q-human-1', submissionId: 701, text: '人类排队跟进消息', mode: 'followUp', origin: 'human', createdAt: 10 },
        { id: 'pane-q-agent-card', submissionId: 702, text: '子代理完成汇报', mode: 'followUp', origin: 'agent', createdAt: 20, meta: { renderer: 'ext:pane-queued-report', title: 'Subagent Report Card' } },
        { id: 'pane-q-human-2', submissionId: 703, text: '待取消排队消息', mode: 'steer', origin: 'human', createdAt: 30 },
      ], 40) },
      uiContributions: paneUi, plugins: [reportsPlugin], primaryTarget: { kind: 'conversation', conversationId: 1 },
    })

    await withStubbedQueueApi(async ({ promotes, withdraws, continues }) => {
      await withStoreRoot(store, e(ConversationPane, { conversationId: 1 }), async ({ host }) => {
        await waitForComposerEditor(host); await flushAct()
        assert.ok(host.querySelector('.composer-queue-bar') === null)
        const ordered = [...host.querySelectorAll<HTMLElement>('.msg-human-pill-queued, [data-testid="pane-queued-report-card"]')]
        assert.ok(ordered.length === 3 && ordered[0]!.textContent?.includes('人类排队跟进消息') && ordered[1]!.textContent?.includes('Subagent Report Card') && ordered[2]!.textContent?.includes('待取消排队消息'))

        const humanRow = ordered[0]!.closest('.msg-human-row')!
        await actClick(mustQuery<HTMLButtonElement>(humanRow, 'button.msg-queued-promote-btn'))
        assert.deepEqual(promotes, [{ id: 1, submissionId: 701 }])
        await actClick(mustQuery<HTMLButtonElement>(humanRow, 'button[aria-label="Withdraw queue and edit"]')); await flushAct()
        assert.ok(withdraws.some((w) => w.id === 1 && String(w.submissionId) === '701') && readComposerText(findVisibleComposerEditor(host)!) === '人类排队跟进消息')

        const steerRow = ordered[2]!.closest('.msg-human-row')!
        assert.ok(steerRow.querySelector('button.msg-queued-promote-btn') === null)
        await actClick(mustQuery<HTMLButtonElement>(steerRow, 'button[aria-label="Discard queued message"]'))
        assert.ok(withdraws.some((w) => w.id === 1 && String(w.submissionId) === '703'))

        act(() => { store.updateLive((prev) => ({ ...prev, conversations: prev.conversations.map((c) => (c.id === 1 ? { ...c, status: 'idle' as const } : c)) })) })
        await flushAct()
        assert.ok(host.querySelector('.composer-queue-bar') === null && host.querySelectorAll('button.msg-queued-promote-btn').length === 0)
        assert.match(host.textContent ?? '', /Paused with 3 queued message\(s\)\./)
        await actClick(mustQuery<HTMLButtonElement>(host, 'button[aria-label="Send the queued messages now"]'))
        assert.deepEqual(continues, [1])
      }, { tooltip: true })
    })
  } finally { resetPluginClientCache() }
})

const reportViews: PluginUiContribution[] = [
  makeRendererUi('ext:reports', 'report', 'ext:report', 'Report'),
  { pluginId: 'ext:reports', surface: 'tool.view', spec: { id: 'job', toolNames: ['job'], title: 'Dispatch', line: [{ source: 'input', summary: 'label' }], detailClient: { module: 'index.tsx', export: 'Job' } } },
]
const report = (id: number, runId: string, peers: string[] = []): ConversationEntry => ({
  id, kind: 'helmx.input', data: { origin: 'agent', text: runId,
    meta: { renderer: 'ext:report', backgroundRunId: runId, report: { otherRunningTasks: peers.map((runId) => ({ runId })) } } },
})
const reply = (id: number, text: string): ConversationEntry => ({ id, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] }] })
const jobs: ConversationEntry[] = [
  { id: 1, kind: 'helmx.input', data: { origin: 'human', text: '开始' } },
  { id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'toolUse', content: ['a', 'b'].map((id) => ({ type: 'toolCall', name: 'job', id, arguments: { label: `Worker ${id}` } })) }] },
  ...['a', 'b'].map((id, i) => ({ id: 3 + i, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolName: 'job', toolCallId: id, details: { background: true, runId: id }, content: [{ type: 'text', text: 'started' }] }] })),
  reply(5, '浏览器复测已通过'), report(6, 'a'), reply(7, '重连修复已集成'), report(8, 'b'), reply(9, '已合入主干'),
]

test('图文按生成顺序展示，建议置尾，实时结算、手动折叠与历史回放均可见', async () => {
  const pluginId = 'ext:reports'
  const plugin = makePlugin({ id: pluginId, status: 'active', clientHashes: { 'index.tsx': 'seeded' } })
  const uiContributions: PluginUiContribution[] = [{ pluginId, surface: 'tool.view', spec: {
    id: 'offer', actionId: 'offer', toolNames: ['suggest'], placement: 'after-answer', client: { module: 'index.tsx', export: 'Offer' },
  } }, { pluginId, surface: 'tool.view', spec: {
    id: 'chart', toolNames: ['chart'], placement: 'answer', client: { module: 'index.tsx', export: 'Chart' },
  } }]
  const entries: ConversationEntry[] = [
    jobs[0]!,
    { id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'toolUse', content: [
      { type: 'thinking', thinking: '考虑选项' }, { type: 'text', text: '检查中' },
      { type: 'toolCall', name: 'run_action', id: 'offer1', arguments: { actionId: 'ext:reports.offer', input: {} } },
    ] }] },
    { id: 3, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolName: 'run_action', toolCallId: 'offer1', content: 'ok' }] },
    reply(4, '前言'),
    { id: 5, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'toolUse', content: [
      { type: 'toolCall', name: 'chart', id: 'chart1', arguments: {} },
    ] }] },
    { id: 6, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolName: 'chart', toolCallId: 'chart1', content: 'ok' }] },
    reply(7, '正文'),
  ]
  seedPluginClientModule(pluginId, 'index.tsx', {
    Chart: () => e('span', { 'data-chart': true }, '图表'),
    Offer: ({ detail }: ToolViewProps) =>
      e('button', { 'data-offer': true, onClick: (event: React.MouseEvent<HTMLButtonElement>) => detail?.onOpen(event.currentTarget) }, '选择'),
  })
  try {
    const storeOpts = { plugins: [plugin], uiContributions }
    const conversation = makeConv({ status: 'idle' })
    const store = makeTestStore({ ...storeOpts, conversations: [conversation] })
    const timeline = (pending: boolean) => e(ConversationTimeline, {
      conversation: pending ? { ...conversation, status: 'working' } : conversation,
      detailEntries: pending ? entries.slice(0, 2) : entries, live: pending ? makeLive([]) : undefined, onRequestEdit: () => {},
    })
    await withStoreRoot(store, timeline(true), async ({ host, rerender }) => {
      await actClick(mustQuery(host, '[data-process-toggle="shell"]'))
      await actClick(mustQuery(host, '[data-offer]'))
      const detail = mustQuery(document.body, '.helmx-timeline-detail')
      await rerender(timeline(false))
      assert.ok(document.body.contains(detail) && detail.textContent?.includes('ok'))
    })
    for (const live of [makeLive([]), undefined]) {
      await withTimeline({ entries, live, storeOpts }, async ({ host, renderConv }) => {
        await waitForCondition(() => !!host.querySelector('[data-offer]'))
        const card = mustQuery(host, '[data-offer]')
        const process = mustQuery<HTMLElement>(host, '.msg-ai-process-body')
        if (live) {
          assert.ok(process.hidden)
          await renderConv(makeConv({ status: 'idle' }), null)
        }
        assert.ok(process.hidden && process.textContent?.includes('检查中'))
        const content = host.querySelectorAll('.msg-ai-block > .msg-ai-body, [data-chart], [data-offer]')
        assert.deepEqual([...content].map(el => el.textContent), ['前言', '图表', '正文', '选择'])
        await withMockClipboard(async ({ copied }) => {
          await actClick(mustQuery(host, '.msg-ai-footer button[aria-label="Copy"]'))
          assert.deepEqual(copied, ['前言\n\n正文'])
        })
        for (const hidden of [false, true]) {
          if (live) await act(async () => { window.dispatchEvent(new CustomEvent('helmx:shortcut', { detail: { action: 'toggle-process-groups', panel: 'primary' } })) })
          else await actClick(mustQuery(host, '[data-process-toggle="shell"]'))
          assert.equal(process.hidden, hidden)
          assert.ok(host.querySelectorAll('[data-offer]').length === 1 && host.contains(card) && !card.closest('[hidden], .msg-ai-process'))
        }
      })
    }
  } finally { resetPluginClientCache() }
})

test('插话前后的派工按普通步骤折叠，大纲只定位回答卡片', async () => {
  const pluginId = 'ext:gallery'
  const plugin = makePlugin({ id: pluginId, status: 'active', clientHashes: { 'index.tsx': 'seeded' } })
  const view = { module: 'index.tsx', export: 'Item' }
  const toolViews = [
    { pluginId, spec: { id: 'chart', toolNames: ['plot'], placement: 'answer' as const, client: view } },
    { pluginId, spec: { id: 'build', toolNames: ['build'], title: 'Dispatch', detailClient: view } },
  ]
  const entries: ConversationEntry[] = [jobs[0]!, { id: 2, kind: 'helmx.input', data: { origin: 'human', text: '再画一张', createdAt: 20 }, createdAt: 20 },
    { id: 3, kind: 'pi.assistant', model: [{ role: 'assistant', responseId: 'demo', content: [
      { type: 'text', text: '已启动' }, { type: 'text', text: '完成' },
    ] }] }]
  const items = buildTimelineItems(entries, { toolViews, externalTraces: { settled: [{
    turnId: 'demo', steeredInputs: [{ entryId: 2, afterContentIndex: 1 }],
    toolSteps: ['build', 'build', 'plot', 'build', 'build'].map((toolName, i) => ({
      toolName, status: 'done' as const, callId: `job-${i}`, afterContentIndex: i < 2 ? 0 : 1,
      startedAt: i < 2 ? 1 : 50,
    })),
  }] } })
  const conv = makeConv({ status: 'idle' })
  const store = makeTestStore({ plugins: [plugin], conversations: [conv] })
  const nodes = buildConversationOutline(items, undefined, createWebTranslator('en'))
  assert.deepEqual(nodes.flatMap(node => node.kind === 'card' ? [node.cardId] : []), ['tool:job-2'])
  const timeline = e(ConversationTimeline, { conversation: conv, detailEntries: entries, timelineItems: items, onRequestEdit: () => {} })
  seedPluginClientModule(pluginId, 'index.tsx', { Item: ({ callId }: ToolViewProps) => e('span', null, callId) })
  try {
    await withStoreRoot(store, timeline, async ({ host }) => {
      await flushAct()
      const toggles = host.querySelectorAll('[data-process-toggle="shell"]')
      assert.equal(toggles.length, 2)
      for (const toggle of toggles) await actClick(toggle)
      assert.deepEqual([...host.querySelectorAll('.msg-ai-process-body')].map(el => el.querySelectorAll('.helmx-timeline-row').length), [2, 2])
      assert.deepEqual([...host.querySelectorAll('.msg-ai-block > [data-answer-block]')].map(el => el.getAttribute('data-answer-block')), ['tool:job-2', 'text:0'])
    })
  } finally { resetPluginClientCache() }
})

test('后台会话独立运行时，正文只滚动本会话命令，派工成功后主会话正常结算', async () => {
  const plugin = makePlugin({ id: 'ext:reports', status: 'active', clientHashes: { 'index.tsx': 'seeded' } })
  const entries = jobs.slice(0, 5)
  const child = makeConv({ id: 2, parentConversationId: 1, parentToolCallId: 'a', status: 'working' })
  const conversation = makeConv({ status: 'working' })
  const live = (command: string, result = ''): ConversationLive => ({ ...makeLive([]), tools: [
    { callId: 'cmd', toolName: 'bash', input: { command }, status: 'running', result },
  ] })
  try {
    await withTimeline({ conversation, entries, live: live('git status'), storeOpts: {
      conversations: [conversation, child], plugins: [plugin], uiContributions: reportViews,
      conversationLives: { 2: { ...live('child-private-command'), conversationId: 2 } },
    } }, async ({ host, renderConv }) => {
      const head = mustQuery<HTMLElement>(host, '.msg-ai-process')
      assert.match(head.textContent ?? '', /Running process/)
      assert.match(head.textContent ?? '', /git status/)
      assert.doesNotMatch(head.textContent ?? '', /Waiting for reports|child-private-command/)
      await renderConv(conversation, live('pnpm verify', 'Collecting\nTests 87 passed'))
      assert.match(head.textContent ?? '', /pnpm verify/)
      assert.doesNotMatch(head.textContent ?? '', /Tests 87 passed/)
      await renderConv(conversation, live('pnpm verify', 'Tests 87 passed\nTests 160 passed'))
      assert.equal(head.querySelector('.conv-activity-item:last-child .helmx-timeline-row-summary')?.textContent, 'pnpm verify')
      assert.ok(!head.querySelector('[data-activity=output]'))
      assert.doesNotMatch(head.textContent ?? '', /Collecting|child-private-command/)
      await renderConv({ ...conversation, status: 'idle' }, null)
      assert.equal(host.querySelector('.msg-ai-block > .msg-ai-body')?.textContent, '浏览器复测已通过')
      assert.equal(head.querySelectorAll('.spin-slow').length, 0)
    })
  } finally { resetPluginClientCache() }
})

test('连续汇报保留各轮正文与原有派工行，详情按需挂载', async () => {
  const conversation = makeConv({ status: 'idle' })
  const plugin = makePlugin({ id: 'ext:reports', name: 'Reports', status: 'active', clientHashes: { 'index.tsx': 'seeded' } })
  const store = makeTestStore({ conversations: [conversation], conversationDetails: { 1: { ...conversation, entries: jobs } }, uiContributions: reportViews, plugins: [plugin] })
  seedPluginClientModule('ext:reports', 'index.tsx', {
    Job({ callId }: ToolViewProps) { return e('span', null, `详情 ${callId}`) },
    Report: ({ entry }: { entry: ConversationEntry }) => e('span', null, `汇报 ${entry.id}`),
  })
  const timeline = (count: number) => e(ConversationTimeline, { conversation, detailEntries: jobs.slice(0, count), onRequestEdit: () => {} })
  try {
    await withStoreRoot(store, timeline(5), async ({ host, rerender }) => {
      await flushAct()
      const first = mustQuery<HTMLElement>(host, '.msg-ai-process-body')
      const answer = mustQuery(host, '.msg-ai-block > .msg-ai-body')
      assert.equal(answer.textContent, '浏览器复测已通过')
      assert.ok(first.hidden)
      await actClick(mustQuery(host, '[data-process-toggle="shell"]'))
      const calls = [...first.querySelectorAll('.helmx-timeline-row')]
      assert.equal(calls.length, 2)
      assert.match(calls[0]!.textContent ?? '', /Dispatch.*Worker a/)
      await rerender(timeline(9))
      await flushAct()
      assert.ok(!first.hidden && first.isConnected && answer.isConnected)
      assert.deepEqual([...host.querySelectorAll('.msg-ai-block > .msg-ai-body')].map((el) => el.textContent), ['浏览器复测已通过', '重连修复已集成', '已合入主干'])
      assert.deepEqual([...host.querySelectorAll('.timeline-inner > [data-entry-id] > .plugin-card')].map((el) => el.textContent), ['汇报 6', '汇报 8'])
      assert.ok(calls.every(row => row.isConnected && !row.hasAttribute('data-error') && !row.querySelector('.spin-slow')))
      assert.doesNotMatch(document.body.textContent ?? '', /详情 b/)
      await actClick(mustQuery(calls[1]!, 'button'))
      await waitForCondition(() => !!document.body.textContent?.includes('详情 b'))
      const fork = { ...conversation, forkedFrom: { conversationId: 42, entryId: 5 } }
      await rerender(e(ConversationTimeline, { conversation: fork, detailEntries: jobs.slice(0, 5), onRequestEdit: () => {} }))
      assert.equal(host.querySelector('.msg-ai-block > .msg-ai-body')?.textContent, '浏览器复测已通过')
    })
  } finally { resetPluginClientCache() }
})

test.each(['answer', 'after-answer'] as const)('历史卡片 %s 按条目取回超长输入，拒绝不匹配的调用并允许重试', async placement => {
  const pluginId = 'ext:reports'
  const plugin = makePlugin({ id: pluginId, status: 'active', clientHashes: { 'index.tsx': 'seeded' } })
  const uiContributions: PluginUiContribution[] = [{ pluginId, surface: 'tool.view', spec: {
    id: 'offer', actionId: 'offer', toolNames: ['suggest'], placement, client: { module: 'index.tsx', export: 'Offer' },
  } }]
  const actionId = 'ext:reports.offer'
  const source = 'content'.repeat(11000)
  const assistant = (id: string, args: unknown): ConversationEntry => ({ id: 2, kind: 'pi.assistant', model: [
    { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', name: 'run_action', id, arguments: args }] },
  ] })
  const entries: ConversationEntry[] = [jobs[0]!,
    { ...assistant('a', { actionId, _truncated: true }), data: { truncated: true, totalBytes: source.length } },
    { id: 3, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolName: 'run_action', toolCallId: 'a', content: 'ok' }] }, reply(4, '正文')]
  const original = conversationsApi.getEntry
  let reads = 0
  const seen: unknown[] = []
  seedPluginClientModule(pluginId, 'index.tsx', { Offer: ({ input }: ToolViewProps) => { seen.push(input); return e('div', { 'data-offer': true }) } })
  conversationsApi.getEntry = async (id, entryId) => {
    assert.deepEqual([id, entryId], [1, 2])
    return assistant(++reads === 1 ? 'other' : 'a', { actionId, input: { code: source } })
  }
  try {
    await withTimeline({ entries, storeOpts: { plugins: [plugin], uiContributions } }, async ({ host }) => {
      await waitForCondition(() => !!buttonByText(host, 'Retry'))
      assert.equal(seen.length, 0)
      await actClick(buttonByText(host, 'Retry')!)
      await waitForCondition(() => !!host.querySelector('[data-offer]'))
      assert.equal(reads, 2)
      assert.deepEqual(seen[0], { actionId, input: { code: source } })
    })
  } finally { conversationsApi.getEntry = original; resetPluginClientCache() }
})

test('独立汇报、用户决定、上下文摘要按实际顺序共用详情，保留插件上下文与打开位置', async () => {
  const pluginId = 'ext:reports'
  const plugin = makePlugin({ id: pluginId, status: 'active', clientHashes: { 'index.tsx': 'seeded' } })
  const uiContributions: PluginUiContribution[] = [makeRendererUi(pluginId, 'report', 'ext:result', 'Report'),
    { pluginId, surface: 'tool.view', spec: { id: 'plan', toolNames: ['offer'], title: 'Plan',
      line: [{ source: 'meta', summary: 'line', outcome: 'choice' }], detailClient: { module: 'index.tsx', export: 'Decision' } } }]
  const call = (id: string) => ({ type: 'toolCall', name: 'offer', id, arguments: { prompt: 'private' } })
  const result = (id: number, toolCallId: string, details: object): ConversationEntry => ({ id, kind: 'pi.tool-result', model: [
    { role: 'toolResult', toolName: 'offer', toolCallId, content: 'ok', details },
  ] })
  const entries: ConversationEntry[] = [
    { id: 1, kind: 'helmx.input', data: { text: 'Long result', origin: 'agent', meta: { renderer: 'ext:result' } } },
    { id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', content: [call('a'), call('b')] }] },
    result(3, 'a', { line: 'Saved' }), result(4, 'b', { line: 'Release', choice: { en: 'Approved', 'zh-CN': '已批准' } }),
    { id: 5, kind: 'pi.compaction', model: [{ role: 'user', content: 'History summary' }] },
  ]
  function Source() {
    const ctx = usePluginContext()
    return <button type="button">Source #{ctx.conversationId}</button>
  }
  seedPluginClientModule(pluginId, 'index.tsx', {
    Report: () => <TimelineDetailRow title="Report" summary="Review"><Source /></TimelineDetailRow>,
    Decision: () => <div>Decision detail</div>,
  })
  try {
    const items = buildTimelineItems(entries, groupUiContributions(uiContributions))
    const outline = buildConversationOutline(items, { locale: 'zh-CN' }, createWebTranslator('zh-CN'))
    assert.ok(outline.some(n => n.kind === 'card' && n.label.includes('已批准') && n.cardId))
    await withTimeline({ entries, storeOpts: { plugins: [plugin], uiContributions } }, async ({ host }) => {
      const rows = [...host.querySelectorAll<HTMLButtonElement>('button.helmx-timeline-row-body[aria-haspopup="dialog"]')]
      assert.deepEqual(rows.map(row => row.textContent), ['ReportReview', 'ApprovedRelease', 'Context compacted'])
      assert.doesNotMatch(host.textContent ?? '', /private|Submitted|Saved|History summary/)
      await actClick(rows[0]!)
      const dialog = mustQuery<HTMLElement>(document.body, '.helmx-timeline-detail')
      assert.match(dialog.textContent ?? '', /1\/3.*Source #1/)
      await actKey(buttonByText(dialog, 'Source #1')!, 'ArrowRight')
      await waitForCondition(() => !!dialog.textContent?.includes('Decision detail'))
      await actClick(mustQuery(dialog, '[aria-label="Next record"]'))
      assert.match(dialog.textContent ?? '', /3\/3.*History summary/)
      await actKey(dialog, 'Escape')
      await waitForCondition(() => document.activeElement === rows[0])
      await actClick(mustQuery(host, '[data-process-toggle]'))
      assert.match(host.textContent ?? '', /Saved/)
      assert.equal(host.querySelectorAll('[data-outline-card-id]').length, 1)
    })
  } finally { resetPluginClientCache() }
})

test('远端审批移出最后一个步骤时保留已打开的详情，标题脱敏不遮住决定', async () => {
  const pluginId = 'ext:reports'
  const plugin = makePlugin({ id: pluginId, status: 'active', clientHashes: { 'index.tsx': 'seeded' } })
  const uiContributions: PluginUiContribution[] = [{ pluginId, surface: 'tool.view', spec: {
    id: 'proposal', toolNames: ['proposal'], line: [{ source: 'meta', summary: 'name', outcome: 'choice' }],
    detailClient: { module: 'index.tsx', export: 'Decision' },
  } }]
  seedPluginClientModule(pluginId, 'index.tsx', { Decision: ({ status }: ToolViewProps) => <div>Proposal {status}</div> })
  const conversation = makeConv({ status: 'idle' })
  const store = makeTestStore({ plugins: [plugin], uiContributions, conversations: [conversation] })
  const timeline = (choice?: string) => {
    const entries: ConversationEntry[] = [jobs[0]!, { id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'toolUse',
      content: [{ type: 'toolCall', name: 'proposal', id: 'a', arguments: {} }] }] }]
    if (choice) entries.push({ id: 3, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolName: 'proposal', toolCallId: 'a',
      content: 'ok', details: { name: 'Token refresh --token example-value', choice } }] })
    return <ConversationTimeline conversation={choice ? conversation : { ...conversation, status: 'working' }}
      live={choice ? undefined : makeLive([])} detailEntries={entries} onRequestEdit={() => {}} />
  }
  try {
    for (const choice of ['Plan approved', 'Revisions requested', 'Approval cancelled']) {
      await withStoreRoot(store, timeline(), async ({ host, rerender }) => {
        await actClick(mustQuery(host, '[data-process-toggle]'))
        await actClick(mustQuery(host, '.trace-group-steps button'))
        const dialog = mustQuery(document.body, '.helmx-timeline-detail')
        await waitForCondition(() => !!dialog.textContent?.includes('Proposal running'))
        await rerender(timeline(choice))
        assert.ok(dialog.isConnected && dialog.textContent?.includes('Proposal done'))
        assert.ok(!host.querySelector('[data-process-toggle]'))
        const row = mustQuery(host, '[data-outline-card-id]')
        assert.equal(row.querySelector('.helmx-timeline-row-title')?.textContent, choice)
        assert.match(row.textContent ?? '', /Token refresh --token \[REDACTED\]/)
        assert.doesNotMatch(row.textContent ?? '', /example-value/)
      })
    }
  } finally { resetPluginClientCache() }
})
