import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test, vi } from 'vitest'
import { act, createElement as e } from 'react'
import { deferred } from '@helmx/test-kit'
import type { ConversationDetail, ConversationEntry, ConversationSummary } from '@helmx/protocol'
import { createWebTranslator } from '../src/i18n/catalog.js'
import {
  buildConversationOutline, buildMarkdownOutline, countOutlineTurns,
  filterOutlineNodes, stripInlineMarkdown, summarizeOutlineText,
} from '../src/conversation/outline-model.js'
import { buildTimelineItems } from '../src/conversation/timeline-model.js'
import { conversationsApi } from '../src/lib/api.js'
import { resetServerClock } from '../src/lib/server-clock.js'
import { seedPluginClientModule } from '../src/lib/plugin-client.js'
import { actClick, actKey, actType, flushMacrotask, mockMatchMedia, waitForCondition, withMountedRoot } from './helpers/dom-harness.js'
import { clickMenuItem } from './helpers/dom-interactions.js'
import { withFetchStub } from './helpers/fetch-stub.js'
import { makeConversation } from './helpers/fixtures.js'
import { HelmxExternalStoreContext, makeTestStore, type TestStoreOverrides } from './helpers/store.js'
import { outlineGeometry } from './helpers/timeline-scroll.js'

const enT = createWebTranslator('en')
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { ConversationPane } = await import('../src/conversation/ConversationPane.js')
const { ConversationOutlinePopover } = await import('../src/conversation/ConversationOutlinePopover.js')

const qEntry = (id: number, text: string, createdAt = 1000, extra: Record<string, unknown> = {}): ConversationEntry =>
  ({ id, kind: 'helmx.input', data: { id: `in-${id}`, text, origin: 'human', ...extra }, createdAt })
const aEntry = (id: number, content: unknown[], extra: Record<string, unknown> = {}): ConversationEntry =>
  ({ id, kind: 'pi.assistant', model: [{ role: 'assistant', ...extra, content }] })
const trEntry = (id: number, toolCallId: string, toolName: string, text = '完成'): ConversationEntry =>
  ({ id, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId, toolName, content: [{ type: 'text', text }] }] })
const makeConv = (id: number, overrides: Partial<ConversationSummary> = {}) =>
  makeConversation(id, { title: '长对话压测', cwd: '/tmp', model: 'faux/model', completionSeq: 2, ...overrides })

const seededFetch: typeof fetch = async () => new Response('', { headers: { 'x-helmx-client-hash': 'seeded' } })
const outlineItems = (scope: ParentNode = document) => [...scope.querySelectorAll<HTMLButtonElement>('.conversation-outline-item')]
const expandTurn = async () => actClick(document.querySelector<HTMLButtonElement>('.helmx-outline-row[aria-level="1"] [data-outline-toggle]')!)
const exampleToolView = {
  pluginId: 'builtin:workflow', surface: 'tool.view',
  spec: { id: 'example-card', toolNames: ['example'], placement: 'record' as const, line: [{ source: 'input' as const, summary: 'prompt' }], client: { module: 'index.tsx', export: 'ExampleToolView' } },
}

async function withScrollSpy<T>(fn: (scrolled: HTMLElement[]) => Promise<T>): Promise<T> {
  const scrolled: HTMLElement[] = []
  const orig = HTMLElement.prototype.scrollIntoView
  HTMLElement.prototype.scrollIntoView = function () { scrolled.push(this) }
  try { return await fn(scrolled) } finally { HTMLElement.prototype.scrollIntoView = orig }
}

async function withPane(
  conv: ConversationSummary, entries: ConversationEntry[],
  opts: { storeOpts?: TestStoreOverrides; detailExtra?: Record<string, unknown>; panel?: string },
  fn: (host: HTMLElement) => Promise<void>,
) {
  const store = makeTestStore({ conversations: [conv], conversationDetails: { [conv.id]: { ...conv, entries, ...opts.detailExtra } }, ...opts.storeOpts })
  await withMountedRoot(e(HostStoreProviders, { value: store }, e(ConversationPane, { conversationId: conv.id })), async ({ host }) => {
    if (opts.panel) host.setAttribute('data-helmx-panel', opts.panel)
    await fn(host)
  })
}

describe('conversation-outline', () => {
  afterEach(() => { resetServerClock(); vi.restoreAllMocks() })

  test('outline-model 纯函数：行内清理、Markdown/Setext/嵌套围栏标题、树构建、过滤、compacting 与激活条目推导', () => {
    assert.equal(stripInlineMarkdown('**加粗** 与 `code` 及 [链接](https://example.com)'), '加粗 与 code 及 链接')
    assert.deepEqual([
      summarizeOutlineText('\n\n# 第一行标题\n第二行正文', 0, enT), summarizeOutlineText('- 列表首项\n第二行', 0, enT),
      summarizeOutlineText('   ', 2, enT), summarizeOutlineText('', 0, enT),
    ], ['第一行标题', '列表首项', '[attachment ×2]', '(empty message)'])

    assert.deepEqual(buildMarkdownOutline('## 安装\n\n#### 验证\n###### 细节\n#### 排查\n## 发布').map((n) => [n.key, n.parentHeadingKey, n.text]), [
      ['outline:markdown:0', undefined, '安装'], ['outline:markdown:1', 'outline:markdown:0', '验证'], ['outline:markdown:2', 'outline:markdown:1', '细节'],
      ['outline:markdown:3', 'outline:markdown:0', '排查'], ['outline:markdown:4', undefined, '发布'],
    ])

    const md1 = ['# 架构总览', '介绍', '```bash', '# 注释', '```', '## 核心模块 `kernel`', '~~~python', '## py', '~~~', '### 1. 状态机设计 ###', '> ### 引用中的章节', '#### H4'].join('\n')
    assert.deepEqual(buildMarkdownOutline(md1).map(({ level, text, line }) => [level, text, line]), [
      [1, '架构总览', 1], [2, '核心模块 kernel', 6], [3, '1. 状态机设计', 10], [3, '引用中的章节', 11], [4, 'H4', 12],
    ])
    assert.deepEqual(buildMarkdownOutline(''), [])

    const md2 = ['Setext 一级标题', '===', '', '````markdown', '```bash', '# 嵌套伪标题', '```', '````', '', '    # 缩进伪标题', '', 'Setext 二级标题', '---', '', '## 正常 ATX 标题'].join('\n')
    assert.deepEqual(buildMarkdownOutline(md2).map(({ level, text, line }) => [level, text, line]), [
      [1, 'Setext 一级标题', 1], [2, 'Setext 二级标题', 12], [2, '正常 ATX 标题', 15],
    ])

    const nodes = buildConversationOutline(buildTimelineItems([
      qEntry(1, '帮我分析数据库慢查询\n附上日志', 1000), aEntry(2, [{ type: 'text', text: '# 慢查询根因\n\n## 索引缺失分析\n正文' }]),
      { id: 3, kind: 'pi.reset', data: { handoff: '已重置' } }, qEntry(4, '接下来优化 Redis 缓存策略', 2000), aEntry(5, [{ type: 'text', text: '## 缓存过期与淘汰策略' }]),
    ]), undefined, enT)
    assert.equal(countOutlineTurns(nodes), 2)
    const headings = nodes.filter((node) => node.kind === 'heading')
    assert.deepEqual(headings.map((node) => node.parentHeadingKey), [undefined, headings[0]!.key, undefined])
    assert.deepEqual(nodes.map((n) => n.kind === 'human' ? `Q#${n.turnIndex}:${n.label}` : n.kind === 'heading' ? `H${n.level}:${n.text}` : n.kind === 'divider' ? `D:${n.divider}` : n.kind),
      ['Q#1:帮我分析数据库慢查询', 'H1:慢查询根因', 'H2:索引缺失分析', 'D:reset', 'Q#2:接下来优化 Redis 缓存策略', 'H2:缓存过期与淘汰策略'])
    assert.deepEqual(filterOutlineNodes(nodes, { mode: 'questions' }).map((n) => n.kind), ['human', 'divider', 'human'])
    assert.deepEqual(filterOutlineNodes(nodes, { mode: 'dialogue' }).map((n) => n.kind), ['human', 'heading', 'heading', 'divider', 'human', 'heading'])
    assert.deepEqual(filterOutlineNodes(nodes, { query: '索引缺失' }).map((n) => (n.kind === 'human' ? `Q#${n.turnIndex}` : n.kind === 'heading' ? n.text : n.kind)), ['Q#1', '索引缺失分析'])
    assert.deepEqual(filterOutlineNodes(nodes, { query: '附上日志' }).map((n) => [n.kind, n.entryId]), [['human', '1']])
    assert.deepEqual(filterOutlineNodes(nodes, { query: '#2' }).map((n) => n.entryId), ['4'])

    const divs = buildConversationOutline(buildTimelineItems([qEntry(1, '旧'), { id: 2, kind: 'pi.compaction', model: [{ role: 'user', content: '摘' }] }], { compacting: true }), undefined, enT).filter((n) => n.kind === 'divider')
    assert.deepEqual(divs.map((d) => [d.label, d.entryId]), [['Context compacted', '2'], ['Compacting context…', 'divider:compacting']])

  })

  test('ConversationPane 大纲滚动定位、业务卡二级锚与三态模式切换', async () => {
    await withPane(makeConv(10), [
      qEntry(101, '第一个问题：如何配置节点隧道？', 1000), aEntry(102, [{ type: 'text', text: '# 隧道配置指南\n正文一\n## 端口转发命令\n正文二' }]),
      qEntry(103, '第二个问题：如何排查插件加载失败？', 2000), aEntry(104, [{ type: 'text', text: '排查步骤如下。' }]),
    ], {}, async (host) => {
      const trigger = document.querySelector<HTMLButtonElement>('.conversation-outline-trigger')!
      assert.equal(trigger.textContent, 'Outline')
      await actClick(trigger)
      assert.equal(outlineItems().length, 2)
      assert.deepEqual([...document.querySelectorAll('.conversation-outline-answer .conversation-outline-item-label')].map(el => el.textContent), ['隧道配置指南', '排查步骤如下。'])
      await expandTurn()
      assert.equal(outlineItems().length, 4)
      assert.deepEqual(outlineItems().filter((row) => row.classList.contains('conversation-outline-heading'))
        .map((row) => [row.textContent, row.closest('[role=treeitem]')?.getAttribute('aria-level')]), [['隧道配置指南', '2'], ['端口转发命令', '3']])
      const turn = outlineItems()[0]!
      const turnBranch = turn.closest('[role=treeitem]')!
      const turnToggle = turnBranch.querySelector<HTMLButtonElement>('[data-outline-toggle]')!
      await actClick(turnToggle)
      assert.equal(turnBranch.getAttribute('aria-expanded'), 'false')
      assert.equal(outlineItems().length, 2)
      const search = document.querySelector<HTMLInputElement>('.conversation-outline-popover input')!
      await actType(search, '端口转发')
      assert.deepEqual(outlineItems().map((row) => row.querySelector('.conversation-outline-item-label')?.textContent), [
        '第一个问题：如何配置节点隧道？', '隧道配置指南', '端口转发命令',
      ])
      await actType(search, '')
      assert.equal(outlineItems().length, 2)
      await actKey(turn, 'ArrowRight')
      assert.equal(turnBranch.getAttribute('aria-expanded'), 'true')
      await actKey(turn, 'ArrowRight')
      assert.ok(document.activeElement === outlineItems()[1])
      await actKey(outlineItems()[1], 'ArrowLeft')
      assert.equal(outlineItems().length, 3)
      await actKey(outlineItems()[1], 'ArrowRight')
      await withScrollSpy(async (scrolled) => {
        await actClick(outlineItems().find((b) => (b.textContent ?? '').includes('端口转发命令'))!)
        assert.ok(scrolled.at(-1)!.tagName.toLowerCase() === 'h2' && /端口转发命令/.test(scrolled.at(-1)!.textContent ?? ''))
        assert.ok(host.querySelector<HTMLElement>('[data-entry-id="102"]')?.className.includes('entry-highlighted'))
      })
    })

    // 业务卡二级锚 + plugin-card 定位
    seedPluginClientModule('builtin:workflow', 'index.tsx', {
      ExampleToolView: () => e('div', { className: 'stub-example-card' }, 'example stub'),
      BackgroundReportCard: () => e('div', { className: 'stub-report-card' }, 'report stub'),
    })
    const cardEntries: ConversationEntry[] = [
      qEntry(201, '展示大纲现状', 1000),
      aEntry(202, [{ type: 'toolCall', id: 'call-1', name: 'example', arguments: { prompt: '调研Outline现状' } }]),
      trEntry(203, 'call-1', 'example'),
      qEntry(204, '后台子代理任务已结算。以下为运行 abc123 的结果数据。', 3000, { origin: 'agent', whenBusy: 'followUp', meta: { renderer: 'workflow:background-report', backgroundRunId: 'abc123', kind: 'subagent_report' } }),
    ]
    const uiContributions = [exampleToolView, { pluginId: 'builtin:workflow', surface: 'timeline.renderer', spec: { id: 'background-report', kinds: ['helmx.input'], matchMeta: { renderer: 'workflow:background-report' }, client: { module: 'index.tsx', export: 'BackgroundReportCard' } } }]
    await withFetchStub(seededFetch, async () => {
      await withPane(makeConv(11), cardEntries, { storeOpts: { uiContributions } }, async (host) => {
        assert.ok(host.querySelector('[data-outline-card-id="tool:call-1"]'))
        await actClick(document.querySelector<HTMLButtonElement>('.conversation-outline-trigger')!)
        const modeBtns = [...document.querySelectorAll<HTMLButtonElement>('.conversation-outline-mode .segmented-control-btn')]
        assert.deepEqual(modeBtns.map((b) => b.textContent?.trim()), ['Conversation', 'Questions only', 'All'])
        const kindOf = (b: HTMLElement) => b.className.match(/conversation-outline-(human|assistant|heading|card|divider)/)?.[1]
        assert.deepEqual(outlineItems().map(kindOf), ['human'])
        await actClick(modeBtns[2]!)
        await expandTurn()
        assert.deepEqual(outlineItems().map(kindOf), ['human', 'card', 'card'])

        await withScrollSpy(async (scrolled) => {
          await actClick(outlineItems().find((b) => (b.textContent ?? '').includes('example：调研Outline现状'))!)
          assert.ok(scrolled.at(-1)!.getAttribute('data-outline-card-id') === 'tool:call-1' && host.querySelector('[data-entry-id="202"]')?.className.includes('entry-highlighted'))
          await actClick(document.querySelector<HTMLButtonElement>('.conversation-outline-trigger')!)
          await expandTurn()
          await actClick(outlineItems().find((b) => (b.textContent ?? '').includes('后台子代理任务已结算'))!)
          assert.ok(scrolled.at(-1)!.getAttribute('data-entry-id') === '204' && scrolled.at(-1)!.querySelector('.stub-report-card'))
        })
      })
    })

    // Popover 三态 + showModeToggle=false
    const popNodes = buildConversationOutline(buildTimelineItems([
      qEntry(1, '人类第一问'), aEntry(2, [{ type: 'toolCall', id: 'c1', name: 'example', arguments: { prompt: '巡检' } }], { stopReason: 'toolUse' }),
      trEntry(21, 'c1', 'example'), aEntry(22, [{ type: 'text', text: '# 一级结论\n详情' }], { stopReason: 'stop' }), qEntry(3, '后台代理触发输入', 2000, { origin: 'agent' }), { id: 4, kind: 'pi.compaction', model: [{ role: 'user', content: '摘要' }] },
    ], { toolViews: [{ pluginId: 'builtin:workflow', spec: { id: 'example-card', toolNames: ['example'], placement: 'record' as const, line: [{ source: 'input' as const, summary: 'prompt' }] } }] }), undefined, enT)
    const store = makeTestStore()
    const renderPop = (showModeToggle: boolean) => e(HelmxExternalStoreContext.Provider, { value: store }, e(ConversationOutlinePopover, { nodes: popNodes, showModeToggle, portalled: false, forceMount: true, onSelectTarget: () => {} }))
    await withMountedRoot(renderPop(true), async ({ host, rerender }) => {
      await actClick(host.querySelector<HTMLButtonElement>('.conversation-outline-trigger')!)
      const btns = [...host.querySelectorAll<HTMLButtonElement>('.conversation-outline-mode .segmented-control-btn')]
      const labels = () => outlineItems(host).map((el) => el.textContent ?? '')
      assert.equal(labels().length, 3)
      await actClick(btns[1]!); assert.equal(labels().length, 2)
      await actClick(btns[2]!); assert.ok(labels().length === 5 && labels().some((t) => t.includes('example：巡检')) && labels().some((t) => t.includes('后台代理触发输入')))
      await rerender(renderPop(false))
      assert.ok(!host.querySelector('.conversation-outline-mode') && labels().length === 5)
    })
  })

  test('问答共享一级行，首句和问题分别直跳，重开不加载标题或历史', async () => {
    const api = vi.spyOn(conversationsApi, 'getDetail')
    await withPane(makeConv(27), [
      qEntry(1, '发布准备'), aEntry(2, [{ type: 'text', text: '**可以发布。** 下一句不在摘要里。\n## 验收\n版本 1.2' }]),
    ], {}, async host => {
      const trigger = host.querySelector<HTMLButtonElement>('.conversation-outline-trigger')!
      await withScrollSpy(async scrolled => {
        await actClick(trigger)
        const row = document.querySelector('[role=treeitem]')!
        const answer = row.querySelector<HTMLButtonElement>('.conversation-outline-answer')!
        assert.equal(answer.querySelector('.conversation-outline-item-label')?.textContent, '可以发布。')
        assert.equal(row.getAttribute('aria-expanded'), 'false')
        await actClick(answer)
        assert.equal(scrolled.at(-1)?.dataset.entryId, '2')
        await actClick(trigger)
        await expandTurn()
        assert.equal(outlineItems()[1]?.textContent, '验收')
        await actClick(outlineItems()[0]!)
        assert.equal(scrolled.at(-1)?.dataset.entryId, '1')
        await actClick(trigger)
        assert.equal(outlineItems().length, 1)
        await actType(document.querySelector<HTMLInputElement>('.conversation-outline-popover input'), '版本 1.2')
        assert.equal(outlineItems()[1]?.textContent, '验收')
        assert.equal(api.mock.calls.length, 0)
      })
    })
  })

  test('公开结果的本地和分页大纲都按纯文本显示来源，来源、回答和搜索标题定位到同一条消息', async () => {
    const conv = makeConv(30)
    const replySource = { label: '检查 *任务* · #83' }
    const report = { ...aEntry(83, [{ type: 'text', text: '已核验。\n## 证据\n单测通过' }]), readingTurnId: 83, replySource }
    const row = { entryId: 83, answerEntryId: 83, turnIndex: 2, origin: 'agent' as const, question: replySource.label,
      answer: '已核验。', replySource, hasChildren: true }
    const api = vi.spyOn(conversationsApi, 'getDetail').mockImplementation(async (_, opts) => ({ ...conv, entries: [],
      outline: [opts?.q ? { ...row, matchEntryId: 83 } : row] }))
    for (const paged of [false, true]) {
      await withPane(conv, [qEntry(1, '前一问'), aEntry(2, [{ type: 'text', text: '前一答' }]), report], {
        detailExtra: paged ? { nextCursor: 'previous' } : {},
      }, async host => {
        const trigger = host.querySelector('.conversation-outline-trigger')!
        const target = host.querySelector('[data-entry-id="83"]')!
        const open = async () => {
          await actClick(trigger)
          await waitForCondition(() => outlineItems().length === (paged ? 1 : 2))
          assert.ok(outlineItems().at(-1)?.textContent?.includes(replySource.label))
        }
        await withScrollSpy(async scrolled => {
          await open()
          await actClick(outlineItems().at(-1)!)
          assert.ok(scrolled.at(-1) === target)
          await open()
          await actClick([...document.querySelectorAll('.conversation-outline-answer')].at(-1)!)
          assert.ok(scrolled.at(-1) === target)
          await open()
          await expandTurn()
          assert.equal(outlineItems().at(-1)?.textContent, '证据')
          await actClick(outlineItems().at(-1)!)
          assert.ok(scrolled.at(-1) === target.querySelector('h2'))
          await open()
          const input = document.querySelector<HTMLInputElement>('.conversation-outline-popover input')!
          await actType(input, '单测通过')
          if (paged) await waitForCondition(() => api.mock.calls.at(-1)?.[1]?.q === '单测通过' && outlineItems().length === 1)
          assert.ok(outlineItems()[0]?.textContent?.includes(replySource.label))
          assert.ok(!document.querySelector('.conversation-outline-match'))
          await actKey(input, 'Enter')
          assert.ok(scrolled.at(-1) === (paged ? target : target.querySelector('h2')))
        })
        assert.ok(api.mock.calls.every(([, opts]) => paged && opts?.view === 'outline'))
      })
    }
  })

  test('大纲独立双向翻页，按轮获取未缓存标题树，搜索命中过程时使用真实 entryId', async () => {
    const conv = makeConv(28)
    const row = (entryId: number) => ({
      entryId, question: `问题 ${entryId}`, answerEntryId: entryId + 5, answer: `回答 ${entryId}。`,
      origin: 'human' as const, turnIndex: entryId / 10, hasChildren: true,
    })
    const api = vi.spyOn(conversationsApi, 'getDetail').mockImplementation(async (_id, opts) => {
      if (opts?.view === 'dialogue') return { ...conv, entries: [qEntry(10, '问题 10'), aEntry(15, [{ type: 'text', text: '回答 10。\n## 早期标题' }])] }
      if (opts?.q) return { ...conv, entries: [], outline: [{ ...row(10), matchEntryId: 12 }] }
      if (opts?.cursor === 'older') return { ...conv, entries: [], outline: [row(10)], newerCursor: 'newer' }
      return { ...conv, entries: [], outline: [row(90)], nextCursor: 'older' }
    })
    const jumps: number[] = []
    await withPane(conv, [qEntry(90, '最近一问'), aEntry(95, [{ type: 'text', text: '## 本地标题' }])], {
      detailExtra: { nextCursor: 'timeline:older' },
      storeOpts: { actionOverrides: { loadConversationAroundEntry: async (_, id) => { jumps.push(id); return 'ready' } } },
    }, async host => {
      const trigger = host.querySelector<HTMLButtonElement>('.conversation-outline-trigger')!
      const earlier = () => document.querySelector<HTMLButtonElement>('.conversation-outline-earlier-btn')
      const answer = () => document.querySelector<HTMLButtonElement>('.conversation-outline-answer')!
      await actClick(trigger)
      await waitForCondition(() => !!earlier())
      assert.equal(api.mock.calls[0]![1]?.view, 'outline')
      assert.equal(outlineItems().length, 1)
      await expandTurn()
      assert.equal(outlineItems()[1]?.textContent, '本地标题')
      assert.equal(api.mock.calls.length, 1)
      await actClick(earlier()!)
      assert.equal(outlineItems().length, 1)
      assert.equal(answer().textContent, '回答 10。')
      assert.equal(api.mock.calls.at(-1)?.[1]?.cursor, 'older')
      await expandTurn()
      const opts = api.mock.calls.at(-1)?.[1]
      assert.deepEqual([opts?.view, opts?.turns, opts?.aroundEntryId], ['dialogue', 1, 10])
      assert.equal(outlineItems()[1]?.textContent, '早期标题')
      await expandTurn()
      await expandTurn()
      assert.equal(outlineItems()[1]?.textContent, '早期标题')
      await actClick(document.querySelector('.conversation-outline-newer-btn'))
      assert.equal(api.mock.calls.at(-1)?.[1]?.cursor, 'newer')
      assert.equal(outlineItems().length, 1)
      assert.ok(host.querySelector('[data-entry-id="90"]') && !host.querySelector('[data-entry-id="10"]'))
      await actClick(earlier()!)
      await actClick(answer())
      assert.deepEqual(jumps, [15])
      await actClick(trigger)
      await waitForCondition(() => !!earlier())
      await actType(document.querySelector<HTMLInputElement>('.conversation-outline-popover input'), '配置说明')
      await waitForCondition(() => !!document.querySelector('.conversation-outline-match'))
      const search = api.mock.calls.at(-1)?.[1]
      assert.deepEqual([search?.view, search?.q, search?.cursor, search?.aroundEntryId], ['outline', '配置说明', undefined, undefined])
      await actClick(document.querySelector('.conversation-outline-match'))
      assert.deepEqual(jumps, [15, 12])
      assert.equal(api.mock.calls.filter(([, opts]) => opts?.view !== 'outline').length, 1)
    })
  })

  test('只有过程摘要的完整窗口按需远端搜索，清空后迟到结果不会替换本地行', async () => {
    const conv = makeConv(29)
    const request = deferred<ConversationDetail>()
    const api = vi.spyOn(conversationsApi, 'getDetail').mockReturnValue(request.promise)
    const entries = [qEntry(1, '本地问题'), {
      id: 2, kind: 'helmx.process', data: { throughEntryId: 8, toolCount: 2, thinkingCount: 0 },
    }, aEntry(9, [{ type: 'text', text: '结论。' }])].map(entry => ({ ...entry, readingTurnId: 1 }))
    await withPane(conv, entries, {}, async host => {
      await actClick(host.querySelector('.conversation-outline-trigger'))
      assert.equal(api.mock.calls.length, 0)
      const input = document.querySelector<HTMLInputElement>('.conversation-outline-popover input')!
      await actType(input, '已取消')
      await waitForCondition(() => api.mock.calls.length > 0)
      const opts = api.mock.calls[0]![1]
      assert.deepEqual([opts?.view, opts?.q], ['outline', '已取消'])
      await actType(input, '')
      assert.ok(opts?.signal?.aborted)
      await act(async () => request.resolve({ ...conv, entries: [], outline: [] }))
      assert.ok(outlineItems()[0]?.textContent?.includes('本地问题'))
      assert.equal(api.mock.calls.length, 1)
    })
  })

  test('过程折叠时按阅读线激活并跳到回答同名标题，只有选中过程结果才展开过程', async () => {
    await withPane(makeConv(26), [
      qEntry(1, '分析文件'),
      aEntry(2, [
        { type: 'text', text: '# 检查\n正在分析配置\n```md\n# 伪标题' },
        { type: 'toolCall', id: 'read', name: 'read', arguments: { path: 'a.ts' } },
      ], { stopReason: 'toolUse' }), trEntry(3, 'read', 'read'),
      aEntry(4, [
        { type: 'text', text: '核对修改记录' }, { type: 'toolCall', id: 'log', name: 'bash', arguments: { command: 'git log' } },
      ], { stopReason: 'toolUse' }), trEntry(5, 'log', 'bash'),
      aEntry(6, [{ type: 'text', text: '## 检查\n回答正文\n### 结论' }], { stopReason: 'stop' }),
    ], {}, async host => {
      const trigger = host.querySelector<HTMLButtonElement>('.conversation-outline-trigger')!
      const process = host.querySelector<HTMLElement>('.msg-ai-process-body')!
      const reply = host.querySelector<HTMLElement>('[data-entry-id="2"]')!
      const first = reply.querySelector('h2')!, last = reply.querySelector('h3')!
      const geometry = outlineGeometry(host.querySelector('.timeline-scroll')!, 3000, [
        [host.querySelector('[data-entry-id="1"]')!, 0], [reply, 400], [first, 600], [last, 1100],
      ])
      geometry.setTopSilent(500)
      await actClick(trigger)
      assert.equal(outlineItems().length, 1)
      await expandTurn()
      assert.deepEqual(outlineItems().slice(1).map(row => row.textContent), ['检查', '结论'])
      assert.equal(document.querySelector('.conversation-outline-item.is-current')?.textContent, '检查')
      await geometry.scrollTo(960, 30)
      assert.equal(document.querySelector('.conversation-outline-item.is-current')?.textContent, '结论')
      await withScrollSpy(async scrolled => {
        await actClick(outlineItems()[1]!)
        assert.ok(process.hidden && scrolled.at(-1) === first)
        await actClick(trigger)
        assert.equal(outlineItems().length, 1)
        assert.ok(outlineItems()[0]?.classList.contains('is-current'))
        await actType(document.querySelector<HTMLInputElement>('.conversation-outline-popover input'), '正在分析配置')
        assert.deepEqual(outlineItems().slice(1).map(row => row.textContent), ['检查'])
        await actClick(outlineItems()[1]!)
        await waitForCondition(() => scrolled.at(-1) === process.querySelector('h1'))
        assert.ok(!process.hidden)
        await actClick(trigger)
        await actClick(document.querySelectorAll<HTMLButtonElement>('.conversation-outline-mode .segmented-control-btn')[2]!)
        await expandTurn()
        const note = outlineItems().find(row => row.textContent?.includes('核对修改记录'))!
        await actClick(note)
        assert.ok(scrolled.at(-1) === process.querySelectorAll('.msg-ai-body')[1])
      })
    })
  })

  test('大纲当前项粒度 is-current、实时计时、忽略嵌套卡片标题与粗指针触控聚焦', async () => {
    await withPane(makeConv(12), [
      qEntry(101, '内核架构'), aEntry(102, [{ type: 'text', text: '# 微内核\n一\n## 插件宿主\n二\n## 编排引擎\n三' }]),
      qEntry(103, '深入'), aEntry(104, [{ type: 'text', text: '后续回答\n'.repeat(600) }]),
    ], {}, async (host) => {
      const sc = host.querySelector<HTMLElement>('.timeline-scroll')!
      const hs = [...host.querySelectorAll<HTMLElement>('[data-entry-id="102"] .msg-ai-body h1, [data-entry-id="102"] .msg-ai-body h2')]
      const wrappers = [...sc.querySelectorAll('[data-entry-id]')]
      const geometry = outlineGeometry(sc, 12000, [
        ...[0, 550, 1600, 1700].map((y, i) => [wrappers[i]!, y] as const),
        ...[600, 900, 1300].map((y, i) => [hs[i]!, y] as const),
      ])
      geometry.setTopSilent(810)
      await actClick(host.querySelector<HTMLButtonElement>('.conversation-outline-trigger')!)
      const cur = () => [...document.querySelectorAll<HTMLElement>('.conversation-outline-item.is-current')]
      assert.ok(cur()[0]?.textContent?.includes('内核架构'))
      assert.equal(outlineItems().length, 2)
      await expandTurn()
      await act(async () => { document.querySelector<HTMLInputElement>('.conversation-outline-popover input')?.focus() })
      assert.deepEqual(cur().map((row) => [row.textContent, row.getAttribute('aria-current')]), [['插件宿主', 'location']])
      const pop = document.querySelector<HTMLElement>('.conversation-outline-popover')!
      assert.equal(pop.querySelectorAll('[data-keyboard-target]').length, 0)
      await actKey(pop.querySelector('input'), 'ArrowDown')
      assert.equal(pop.querySelector('[data-keyboard-target]')?.textContent, '微内核')
      assert.equal(cur()[0]?.textContent, '插件宿主')
      await geometry.scrollTo(1210, 30); assert.ok(cur().length === 1 && /编排引擎/.test(cur()[0]!.textContent ?? ''))
      await geometry.scrollTo(0, 30); assert.equal(cur()[0]?.querySelector('.conversation-outline-item-label')?.textContent, '内核架构')
      const trigger = host.querySelector<HTMLButtonElement>('.conversation-outline-trigger')!
      await actKey(pop.querySelector('input'), 'Escape')
      geometry.setTopSilent(11200)
      await actClick(trigger)
      assert.equal(cur()[0]?.querySelector('.conversation-outline-item-label')?.textContent, '深入')
    })


    // 实时计时 + 单轮耗时
    const createdAt = new Date(2026, 10, 10, 14, 0, 0).getTime(), now = Date.now()
    const timeConv = makeConv(20, { status: 'working', runDurationMs: 65_000, runStartedAt: now - 10_100, completionSeq: 2, createdAt, updatedAt: now })
    await withPane(timeConv, [qEntry(1, '第一轮', createdAt), aEntry(2, [{ type: 'text', text: '回答。' }], { timestamp: createdAt + 1000, durationMs: 4200 }), qEntry(3, '第二轮', createdAt + 10_000)], { storeOpts: { locale: 'zh-CN' } }, async (host) => {
      const titleBtn = host.querySelector<HTMLButtonElement>('.pane-title-btn')!
      await actClick(titleBtn)
      const meta = document.querySelector<HTMLElement>('.conversation-title-popover')?.textContent ?? ''
      const tm = /累计\s*1m(\d{2})s/.exec(meta), cm = /当前运行\s*(\d{2})s/.exec(meta)
      assert.ok(/创建于/.test(meta) && /2026-11-10 14:00:00/.test(meta) && /2 轮/.test(meta) && tm && cm)
      const curSec = Number(cm[1]), totSec = 60 + Number(tm[1])
      assert.ok(curSec >= 10 && curSec < 30 && totSec === 65 + curSec)
      await actClick(titleBtn)
      await actClick(host.querySelector<HTMLButtonElement>('.conversation-outline-trigger')!); await flushMacrotask()
      const om = /共 2 轮 · 累计 1m(\d{2})s/.exec(document.querySelector<HTMLElement>('.conversation-outline-summary')?.textContent ?? '')
      assert.ok(om && 60 + Number(om[1]) >= totSec && 60 + Number(om[1]) < 95)
      assert.equal(document.querySelector<HTMLElement>('.conversation-outline-assistant .conversation-outline-duration')?.textContent, '4.2s')
    })

    // 忽略嵌套卡片标题 + 粗指针触控聚焦
    seedPluginClientModule('builtin:workflow', 'index.tsx', { ExampleToolView: () => e('div', { className: 'stub-nested-md-card' }, e('div', { className: 'msg-ai-body' }, e('h1', null, '嵌套H1'), e('h2', null, '嵌套H2'))) })
    await withFetchStub(seededFetch, async () => {
      await withScrollSpy(async (scrolled) => {
        await withPane(makeConv(21), [
          qEntry(301, '嵌套'),
          aEntry(302, [{ type: 'text', text: '# 回合主标题\n```md\n# 代码示例' }], { stopReason: 'stop' }),
          aEntry(303, [{ type: 'toolCall', id: 'cn', name: 'example', arguments: { prompt: 'n' } }], { stopReason: 'toolUse' }),
          trEntry(304, 'cn', 'example'),
          aEntry(305, [{ type: 'text', text: '## 回合子标题\n```\n## 代码示例' }, { type: 'thinking', thinking: '完成' }], { stopReason: 'stop' }),
        ], { storeOpts: { uiContributions: [exampleToolView] } }, async (host) => {
          assert.ok(host.querySelector('.stub-nested-md-card h1'))
          const titles = [...host.querySelectorAll('.msg-ai-block > .msg-ai-body :is(h1,h2,h3)')]
          await actClick(host.querySelector<HTMLButtonElement>('.conversation-outline-trigger')!)
          await expandTurn()
          assert.deepEqual(outlineItems().slice(1).map(row => row.textContent), titles.map(h => h.textContent))
          await actClick(outlineItems().find((b) => (b.textContent ?? '').includes('回合子标题'))!)
          assert.ok(scrolled.at(-1) === titles[1])
          assert.equal(scrolled.at(-1)?.textContent, '回合子标题')
        })
      })
    })
    const media = mockMatchMedia((q) => q === '(hover: none) and (pointer: coarse)')
    try {
      await withFetchStub(async () => new Response('[]', { status: 200 }), async () => {
        await withPane(makeConv(22), [qEntry(401, '触控测试')], {}, async (host) => {
          await actClick(host.querySelector<HTMLButtonElement>('.conversation-outline-trigger')!)
          const pop = document.querySelector<HTMLElement>('.conversation-outline-popover')!
          assert.ok(document.activeElement === pop && document.activeElement !== pop.querySelector('input'))
        })
      })
    } finally { media.restore() }
  })

  test('键盘导航：Mod+G、IME 保护、loadEarlier 不劫持 Enter、Home/End、Esc 先清搜索、跳转聚焦与重命名 Esc 隔离', async () => {
    const entries: ConversationEntry[] = [
      qEntry(501, '第一问：网络排查', 1000),
      aEntry(502, [{ type: 'thinking', thinking: '思考' }, { type: 'text', text: '# 诊断结论\n\n[详细表格](#详细表格)\n\n## 详细表格\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n```ts\nconst x = 1\n```' }]),
      { id: 503, kind: 'pi.compaction', model: [{ role: 'user', content: '精简摘要' }] },
      qEntry(504, '第二问：性能分析', 2000),
    ]
    vi.spyOn(conversationsApi, 'getDetail').mockResolvedValue({ ...makeConv(23), entries: [], nextCursor: 'outline:older', outline: [
      { entryId: 501, question: '第一问', hasChildren: true, origin: 'human', turnIndex: 1 },
      { entryId: 504, question: '第二问', hasChildren: false, origin: 'human', turnIndex: 2 },
    ] })
    let loadEarlierCalls = 0
    await withPane(makeConv(23), entries, { detailExtra: { nextCursor: 'older' }, panel: 'primary', storeOpts: { actionOverrides: { loadEarlierEntries: async () => { loadEarlierCalls += 1 } } } }, async (host) => {
      assert.deepEqual([host.querySelector<HTMLElement>('.msg-md-table-scroll')?.tabIndex, host.querySelector<HTMLElement>('.code-block-pre')?.tabIndex], [0, 0])
      for (const button of host.querySelectorAll<HTMLButtonElement>('button.helmx-timeline-row-body[aria-expanded="false"]')) await actClick(button)
      for (const trigger of host.querySelectorAll<HTMLButtonElement>('button.helmx-timeline-row-body[aria-haspopup="dialog"]')) {
        await actClick(trigger)
        const detail = document.querySelector<HTMLElement>('.helmx-timeline-detail')!
        assert.equal(detail.querySelector<HTMLElement>('[role="region"]')?.tabIndex, 0)
        await actKey(detail, 'Escape')
        await waitForCondition(() => document.activeElement === trigger)
      }

      await withScrollSpy(async () => {
        await actClick(host.querySelector<HTMLAnchorElement>('a[href^="#"]')!)
        assert.ok(document.activeElement === host.querySelector('h2'))

        const fire = (panel: string) => act(async () => { window.dispatchEvent(new CustomEvent('helmx:shortcut', { detail: { action: 'toggle-outline', panel } })) })
        await fire('split'); assert.ok(!document.querySelector('.conversation-outline-popover'))
        await fire('primary')
        const pop = document.querySelector<HTMLElement>('.conversation-outline-popover')!
        await waitForCondition(() => !!pop.querySelector('.conversation-outline-earlier-btn'))
        const input = pop.querySelector<HTMLInputElement>('input')!, opts = () => outlineItems(pop)

        await actKey(input, 'Home'); assert.equal(opts()[0]!.closest('[role=treeitem]')?.getAttribute('aria-selected'), 'true')
        await actKey(input, 'End'); assert.equal(opts().at(-1)!.closest('[role=treeitem]')?.getAttribute('aria-selected'), 'true')
        await act(async () => { opts()[1]!.focus() }); assert.equal(opts()[1]!.closest('[role=treeitem]')?.getAttribute('aria-selected'), 'true')

        await act(async () => {
          for (const key of ['Enter', 'Escape']) {
            const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
            Object.defineProperty(ev, 'isComposing', { value: true }); input.dispatchEvent(ev)
          }
        })
        assert.ok(document.querySelector('.conversation-outline-popover') !== null)

        const earlierBtn = pop.querySelector<HTMLButtonElement>('.conversation-outline-earlier-btn')!
        let earlierEv!: KeyboardEvent
        await act(async () => { earlierBtn.focus(); earlierEv = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }); earlierBtn.dispatchEvent(earlierEv) })
        assert.ok(!earlierEv.defaultPrevented && document.querySelector('.conversation-outline-popover') && loadEarlierCalls === 0)

        await actType(input, '诊断')
        await act(async () => { input.focus(); input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
        assert.ok(input.value === '' && document.querySelector('.conversation-outline-popover'))

        await actKey(input, 'Home'); await actKey(input, 'Enter')
        const turn501 = host.querySelector<HTMLElement>('[data-entry-id="501"]')!
        assert.ok(turn501.tabIndex === -1 && document.activeElement === turn501)

        let outerEsc = 0
        const onOuter = (ev: KeyboardEvent) => { if (ev.key === 'Escape') outerEsc += 1 }
        window.addEventListener('keydown', onOuter)
        try {
          await actKey(host.querySelector<HTMLButtonElement>('.pane-more-menu button')!, 'Enter')
          await clickMenuItem([...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => (el.textContent ?? '').includes('Rename'))!)
          const renameInput = host.querySelector<HTMLInputElement>('.pane-title-rename-input')!
          await actKey(renameInput, 'Enter', { keyCode: 229 }); assert.ok(host.querySelector('.pane-title-rename-input'))
          let escEv!: KeyboardEvent
          await act(async () => { escEv = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }); renameInput.dispatchEvent(escEv) })
          assert.ok(escEv.defaultPrevented && outerEsc === 0 && !host.querySelector('.pane-title-rename-input'))
        } finally { window.removeEventListener('keydown', onOuter) }
      })
    })
  })

  test('大纲投影：单笔工具失败只有左侧 --err ×（读屏可知名义），文字保持中性；回合最终失败徽标保留', async () => {
    const failedToolResult: ConversationEntry = { id: 7021, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'c-err', toolName: 'example', isError: true, content: [{ type: 'text', text: 'boom' }] }] }
    // Turn 1 ends with a failed tool call that still has a final answer (only the card is marked);
    // turn 2 fails as a whole without any content (the turn-level badge path).
    const nodes = buildConversationOutline(buildTimelineItems([
      qEntry(701, '巡检'), aEntry(702, [{ type: 'toolCall', id: 'c-err', name: 'example', arguments: { prompt: '检查' } }, { type: 'text', text: '最终回答' }]), failedToolResult,
      qEntry(703, '重试'), aEntry(704, [{ type: 'toolCall', id: 'c-last', name: 'bash', arguments: { command: 'ls' } }]), trEntry(7041, 'c-last', 'bash'),
    ], { toolViews: [{ pluginId: 'builtin:workflow', spec: { id: 'example-card', toolNames: ['example'], placement: 'record' as const, line: [{ source: 'input' as const, summary: 'prompt' }] } }] }), { latestAssistantTurnFailed: true }, enT)
    const failedCard = nodes.find((n) => n.kind === 'card' && n.status === 'error')
    assert.ok(failedCard !== null, 'fixture yields an error tool card')
    const store = makeTestStore()
    await withMountedRoot(e(HelmxExternalStoreContext.Provider, { value: store }, e(ConversationOutlinePopover, { nodes, showModeToggle: false, portalled: false, forceMount: true, onSelectTarget: () => {} })), async ({ host }) => {
      await actClick(host.querySelector<HTMLButtonElement>('.conversation-outline-trigger')!)
      const card = host.querySelector<HTMLElement>('.conversation-outline-card[data-status="error"]')!
      assert.ok(card !== null)
      const leading = card.querySelector(':scope > svg')
      assert.ok(leading !== null && leading.classList.contains('lucide-x') && leading.classList.contains('conversation-outline-card-error-icon'))
      assert.ok(card.querySelector('svg.lucide-alert-triangle') === null && card.querySelector('.conversation-outline-status-badge') === null)
      assert.equal(card.querySelector('.helmx-sr-only')?.textContent, 'Failed')
      assert.match(card.querySelector('.conversation-outline-item-label')?.textContent ?? '', /example/)
      // The turn-level failure keeps its own explicit badge on the assistant row.
      const failedTurn = [...host.querySelectorAll<HTMLElement>('.conversation-outline-assistant')].find((el) => el.querySelector('.conversation-outline-status-badge') !== null)
      assert.deepEqual([failedTurn?.querySelector('.conversation-outline-item-label')?.textContent, failedTurn?.querySelector('.conversation-outline-status-badge')?.textContent], ['This turn failed', 'Failed'])
    })
  })

  test('大纲在工作台左侧直接打开，保留 Mod+G 与关闭后的焦点', async () => {
    const entries: ConversationEntry[] = [
      qEntry(601, '第一问：编排排查', 1000),
      aEntry(602, [{ type: 'text', text: '## 诊断结论\n\n回答正文' }]),
    ]
    await withPane(makeConv(24), entries, { panel: 'primary' }, async (host) => {
      const trigger = host.querySelector<HTMLButtonElement>('.conversation-outline-trigger')!
      const workbench = host.querySelector<HTMLButtonElement>('.conv-workbench-btn')!
      assert.ok(trigger !== null && workbench !== null && trigger.nextElementSibling === workbench)
      assert.equal(trigger.getAttribute('aria-label'), 'Conversation outline navigation')
      const openState = () => trigger.getAttribute('aria-expanded')
      const fire = () => act(async () => { window.dispatchEvent(new CustomEvent('helmx:shortcut', { detail: { action: 'toggle-outline', panel: 'primary' } })) })

      await actClick(trigger)
      assert.deepEqual([openState(), document.querySelector('.conversation-outline-popover [role="tree"]') !== null], ['true', true])
      assert.ok(document.activeElement === document.querySelector('.conversation-outline-popover input'))
      await actKey(document.activeElement!, 'Escape')
      await flushMacrotask()
      assert.deepEqual([openState(), document.activeElement === trigger], ['false', true])

      trigger.style.display = 'none'
      await fire()
      assert.equal(openState(), 'false')
      trigger.style.display = ''
      const outside = document.createElement('textarea')
      document.body.appendChild(outside)
      try {
        await fire()
        assert.equal(openState(), 'true')
        await act(async () => { outside.focus(); outside.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse' })) })
        await flushMacrotask()
        assert.deepEqual([openState(), document.activeElement === outside], ['false', true])
      } finally { outside.remove() }
    })

    await withPane(makeConv(25), [], { panel: 'primary' }, async (host) => {
      assert.ok(host.querySelector('.conversation-outline-trigger') === null)
    })
  })
})
