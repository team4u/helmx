import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationEntry, ConversationSummary } from '@helmx/protocol'
import { createWebTranslator } from '../src/i18n/catalog.js'
import {
  buildConversationOutline, buildMarkdownOutline, countOutlineTurns, extractMarkdownHeadingLines,
  extractMarkdownHeadings, filterOutlineNodes, resolveActiveOutlineEntryId, stripInlineMarkdown, summarizeOutlineText,
} from '../src/conversation/outline-model.js'
import { buildTimelineItems } from '../src/conversation/timeline-model.js'
import { resetServerClock } from '../src/lib/server-clock.js'
import { seedPluginClientModule } from '../src/lib/plugin-client.js'
import { actClick, actKey, actType, flushMacrotask, makeRect, mockMatchMedia, withMountedRoot } from './helpers/dom-harness.js'
import { withFetchStub } from './helpers/fetch-stub.js'
import { makeConversation } from './helpers/fixtures.js'
import { HelmxExternalStoreContext, makeTestStore, type TestStoreOverrides } from './helpers/store.js'

const enT = createWebTranslator('en')
Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { ConversationPane } = await import('../src/conversation/ConversationPane.js')
const { ConversationOutlinePopover } = await import('../src/conversation/ConversationOutlinePopover.js')
const e = React.createElement

const qEntry = (id: string, text: string, createdAt = 1000, extra: Record<string, unknown> = {}): ConversationEntry =>
  ({ id, kind: 'helmx.input', data: { id: `in-${id}`, text, origin: 'human', ...extra }, createdAt })
const aEntry = (id: string, content: unknown[], extra: Record<string, unknown> = {}): ConversationEntry =>
  ({ id, kind: 'pi.assistant', model: [{ role: 'assistant', ...extra, content }] })
const trEntry = (id: string, toolCallId: string, toolName: string, text = '完成'): ConversationEntry =>
  ({ id, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId, toolName, content: [{ type: 'text', text }] }] })
const makeConv = (id: number, overrides: Partial<ConversationSummary> = {}) =>
  makeConversation(id, { title: '长对话压测', cwd: '/tmp', model: 'faux/model', completionSeq: 2, ...overrides })

const seededFetch: typeof fetch = async () => new Response('', { headers: { 'x-helmx-client-hash': 'seeded' } })
const outlineItems = (scope: ParentNode = document) => [...scope.querySelectorAll<HTMLButtonElement>('.conversation-outline-item')]
const subagentToolView = {
  pluginId: 'builtin:workflow', surface: 'tool.view',
  spec: { id: 'subagent-card', toolNames: ['subagent'], replaceRow: true, client: { module: 'index.tsx', export: 'SubagentToolView' } },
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
  afterEach(() => resetServerClock())

  test('outline-model 纯函数：行内清理、Markdown/Setext/嵌套围栏标题、树构建、过滤、compacting 与激活条目推导', () => {
    assert.equal(stripInlineMarkdown('**加粗** 与 `code` 及 [链接](https://example.com)'), '加粗 与 code 及 链接')
    assert.deepEqual([
      summarizeOutlineText('\n\n# 第一行标题\n第二行正文', 0, enT), summarizeOutlineText('- 列表首项\n第二行', 0, enT),
      summarizeOutlineText('   ', 2, enT), summarizeOutlineText('', 0, enT),
    ], ['第一行标题', '列表首项', '[attachment ×2]', '(empty message)'])

    assert.deepEqual(buildMarkdownOutline('# 总览\n\n## 安装\n\n### 验证\n#### 细节').map((n) => [n.key, n.headingIndex, n.level, n.text]), [
      ['outline:markdown:0', 0, 1, '总览'], ['outline:markdown:1', 1, 2, '安装'], ['outline:markdown:2', 2, 3, '验证'],
    ])

    const md1 = ['# 架构总览', '介绍', '```bash', '# 注释', '```', '## 核心模块 `kernel`', '~~~python', '## py', '~~~', '### 1. 状态机设计 ###', '> ### 引用中的章节', '#### H4'].join('\n')
    assert.deepEqual(extractMarkdownHeadings(md1), [{ level: 1, text: '架构总览' }, { level: 2, text: '核心模块 kernel' }, { level: 3, text: '1. 状态机设计' }, { level: 3, text: '引用中的章节' }])
    assert.deepEqual(extractMarkdownHeadingLines(md1), [1, 6, 10, 11])
    assert.deepEqual(extractMarkdownHeadingLines(''), [])

    const md2 = ['Setext 一级标题', '===', '', '````markdown', '```bash', '# 嵌套伪标题', '```', '````', '', '    # 缩进伪标题', '', 'Setext 二级标题', '---', '', '## 正常 ATX 标题'].join('\n')
    assert.deepEqual(extractMarkdownHeadings(md2), [{ level: 1, text: 'Setext 一级标题' }, { level: 2, text: 'Setext 二级标题' }, { level: 2, text: '正常 ATX 标题' }])
    assert.deepEqual(extractMarkdownHeadingLines(md2), [1, 12, 15])

    const nodes = buildConversationOutline(buildTimelineItems([
      qEntry('1', '帮我分析数据库慢查询\n附上日志', 1000), aEntry('2', [{ type: 'text', text: '# 慢查询根因\n\n## 索引缺失分析\n正文' }]),
      { id: '3', kind: 'pi.reset', data: { handoff: '已重置' } }, qEntry('4', '接下来优化 Redis 缓存策略', 2000), aEntry('5', [{ type: 'text', text: '## 缓存过期与淘汰策略' }]),
    ]), undefined, enT)
    assert.equal(countOutlineTurns(nodes), 2)
    assert.deepEqual(nodes.map((n) => n.kind === 'human' ? `Q#${n.turnIndex}:${n.label}` : n.kind === 'heading' ? `H${n.level}:${n.text}` : n.kind === 'divider' ? `D:${n.divider}` : n.kind),
      ['Q#1:帮我分析数据库慢查询', 'H1:慢查询根因', 'H2:索引缺失分析', 'D:reset', 'Q#2:接下来优化 Redis 缓存策略', 'H2:缓存过期与淘汰策略'])
    assert.deepEqual(filterOutlineNodes(nodes, { mode: 'questions' }).map((n) => n.kind), ['human', 'divider', 'human'])
    assert.deepEqual(filterOutlineNodes(nodes, { mode: 'dialogue' }).map((n) => n.kind), ['human', 'heading', 'heading', 'divider', 'human', 'heading'])
    assert.deepEqual(filterOutlineNodes(nodes, { query: '索引缺失' }).map((n) => (n.kind === 'human' ? `Q#${n.turnIndex}` : n.kind === 'heading' ? n.text : n.kind)), ['Q#1', '索引缺失分析'])
    assert.deepEqual(filterOutlineNodes(nodes, { query: '附上日志' }).map((n) => [n.kind, n.entryId]), [['human', '1']])
    assert.deepEqual(filterOutlineNodes(nodes, { query: '#2' }).map((n) => n.entryId), ['4'])

    const divs = buildConversationOutline(buildTimelineItems([qEntry('1', '旧'), { id: '2', kind: 'pi.compaction', model: [{ role: 'user', content: '摘' }] }], { compacting: true }), undefined, enT).filter((n) => n.kind === 'divider')
    assert.deepEqual(divs.map((d) => [d.label, d.entryId]), [['Context compacted', '2'], ['Compacting context…', 'compacting:live']])
    assert.deepEqual([
      resolveActiveOutlineEntryId([]),
      resolveActiveOutlineEntryId([{ entryId: '1', top: 120 }, { entryId: '2', top: 400 }], 96),
      resolveActiveOutlineEntryId([{ entryId: '1', top: -320 }, { entryId: '2', top: 40 }, { entryId: '4', top: 260 }], 96),
    ], [undefined, '1', '2'])
  })

  test('ConversationPane 大纲滚动定位、业务卡二级锚与三态模式切换', async () => {
    await withPane(makeConv(10), [
      qEntry('101', '第一个问题：如何配置节点隧道？', 1000), aEntry('102', [{ type: 'text', text: '# 隧道配置指南\n正文一\n## 端口转发命令\n正文二' }]),
      qEntry('103', '第二个问题：如何排查插件加载失败？', 2000), aEntry('104', [{ type: 'text', text: '排查步骤如下。' }]),
    ], {}, async (host) => {
      const trigger = document.querySelector<HTMLButtonElement>('.conversation-outline-trigger')!
      assert.ok(/Outline/.test(trigger.textContent ?? '') && /2/.test(trigger.textContent ?? ''))
      await actClick(trigger)
      assert.equal(outlineItems().length, 5)
      await withScrollSpy(async (scrolled) => {
        await actClick(outlineItems().find((b) => (b.textContent ?? '').includes('端口转发命令'))!)
        assert.ok(scrolled.at(-1)!.tagName.toLowerCase() === 'h2' && /端口转发命令/.test(scrolled.at(-1)!.textContent ?? ''))
        assert.ok(host.querySelector<HTMLElement>('[data-entry-id="102"]')?.className.includes('entry-highlighted'))
      })
    })

    // 业务卡二级锚 + plugin-card 定位
    seedPluginClientModule('builtin:workflow', 'index.tsx', {
      SubagentToolView: () => e('div', { className: 'stub-subagent-card' }, 'subagent stub'),
      BackgroundReportCard: () => e('div', { className: 'stub-report-card' }, 'report stub'),
    })
    const cardEntries: ConversationEntry[] = [
      qEntry('201', '派子代理调研Outline现状', 1000),
      aEntry('202', [{ type: 'toolCall', id: 'call-1', name: 'subagent', arguments: { prompt: '调研Outline现状' } }]),
      trEntry('203', 'call-1', 'subagent'),
      qEntry('204', '后台子代理任务已结算。以下为运行 abc123 的结果数据。', 3000, { origin: 'agent', whenBusy: 'followUp', meta: { renderer: 'workflow:background-report', backgroundRunId: 'abc123', kind: 'subagent_report' } }),
    ]
    const uiContributions = [subagentToolView, { pluginId: 'builtin:workflow', surface: 'timeline.renderer', spec: { id: 'background-report', kinds: ['helmx.input'], matchMeta: { renderer: 'workflow:background-report' }, client: { module: 'index.tsx', export: 'BackgroundReportCard' } } }]
    await withFetchStub(seededFetch, async () => {
      await withPane(makeConv(11), cardEntries, { storeOpts: { uiContributions } }, async (host) => {
        assert.ok(host.querySelector('[data-outline-card-id="tool:call-1"]'))
        await actClick(document.querySelector<HTMLButtonElement>('.conversation-outline-trigger')!)
        const modeBtns = [...document.querySelectorAll<HTMLButtonElement>('.conversation-outline-mode .segmented-control-btn')]
        assert.deepEqual(modeBtns.map((b) => b.textContent?.trim()), ['Conversation', 'Questions only', 'All'])
        const kindOf = (b: HTMLElement) => b.className.match(/conversation-outline-(human|assistant|heading|card|divider)/)?.[1]
        assert.deepEqual(outlineItems().map(kindOf), ['human'])
        await actClick(modeBtns[2]!)
        assert.deepEqual(outlineItems().map(kindOf), ['human', 'card', 'card'])

        await withScrollSpy(async (scrolled) => {
          await actClick(outlineItems().find((b) => (b.textContent ?? '').includes('subagent：调研Outline现状'))!)
          assert.ok(scrolled.at(-1)!.getAttribute('data-outline-card-id') === 'tool:call-1' && host.querySelector('[data-entry-id="202"]')?.className.includes('entry-highlighted'))
          await actClick(document.querySelector<HTMLButtonElement>('.conversation-outline-trigger')!)
          await actClick(outlineItems().find((b) => (b.textContent ?? '').includes('后台子代理任务已结算'))!)
          assert.ok(scrolled.at(-1)!.getAttribute('data-entry-id') === '204' && scrolled.at(-1)!.querySelector('.stub-report-card'))
        })
      })
    })

    // Popover 三态 + showModeToggle=false
    const popNodes = buildConversationOutline(buildTimelineItems([
      qEntry('1', '人类第一问'), aEntry('2', [{ type: 'text', text: '# 一级结论\n详情' }, { type: 'toolCall', id: 'c1', name: 'subagent', arguments: { prompt: '巡检' } }]),
      trEntry('2r', 'c1', 'subagent'), qEntry('3', '后台代理触发输入', 2000, { origin: 'agent' }), { id: '4', kind: 'pi.compaction', model: [{ role: 'user', content: '摘要' }] },
    ], { toolViews: [{ pluginId: 'builtin:workflow', spec: { id: 'subagent-card', toolNames: ['subagent'], replaceRow: true } }] }), undefined, enT)
    const store = makeTestStore()
    const renderPop = (showModeToggle: boolean) => e(HelmxExternalStoreContext.Provider, { value: store }, e(ConversationOutlinePopover, { nodes: popNodes, showModeToggle, portalled: false, forceMount: true, onSelectTarget: () => {} }))
    await withMountedRoot(renderPop(true), async ({ host, rerender }) => {
      await actClick(host.querySelector<HTMLButtonElement>('.conversation-outline-trigger')!)
      const btns = [...host.querySelectorAll<HTMLButtonElement>('.conversation-outline-mode .segmented-control-btn')]
      const labels = () => outlineItems(host).map((el) => el.textContent ?? '')
      assert.equal(labels().length, 3)
      await actClick(btns[1]!); assert.equal(labels().length, 2)
      await actClick(btns[2]!); assert.ok(labels().length === 5 && labels().some((t) => t.includes('subagent：巡检')) && labels().some((t) => t.includes('后台代理触发输入')))
      await rerender(renderPop(false))
      assert.ok(!host.querySelector('.conversation-outline-mode') && labels().length === 5)
    })
  })

  test('大纲当前项粒度 is-current、实时计时、忽略嵌套卡片标题与粗指针触控聚焦', async () => {
    class FakeIO {
      static last?: FakeIO
      constructor(private readonly cb: (entries: unknown[]) => void) { FakeIO.last = this }
      observe() {} unobserve() {} disconnect() {}
      deliver(es: Array<{ target: Element; isIntersecting: boolean }>) { this.cb(es.map((x) => ({ ...x, intersectionRatio: x.isIntersecting ? 1 : 0 }))) }
    }
    const savedIO = (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver
    ;(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = FakeIO
    const origGBCR = Element.prototype.getBoundingClientRect
    let scrollTop = 0
    const headingTops = new Map<Element, number>()
    try {
      await withPane(makeConv(12), [
        qEntry('101', '内核架构'), aEntry('102', [{ type: 'text', text: '# 微内核\n一\n## 插件宿主\n二\n## 编排引擎\n三' }]),
        qEntry('103', '深入'), aEntry('104', [{ type: 'text', text: '后续回答\n'.repeat(600) }]),
      ], {}, async (host) => {
        const sc = host.querySelector<HTMLElement>('.timeline-scroll')!
        const hs = [...host.querySelectorAll<HTMLElement>('[data-entry-id="102"] .msg-ai-body h1, [data-entry-id="102"] .msg-ai-body h2')]
        ;[600, 900, 1300].forEach((t, i) => headingTops.set(hs[i]!, t))
        Object.defineProperties(sc, { scrollHeight: { configurable: true, get: () => 12000 }, clientHeight: { configurable: true, get: () => 800 }, scrollTop: { configurable: true, get: () => scrollTop, set: (v: number) => { scrollTop = Math.max(0, Math.min(v, 11200)) } } })
        Element.prototype.getBoundingClientRect = function (this: Element) {
          const b = headingTops.get(this)
          return b !== undefined ? makeRect({ top: b - scrollTop, height: 28 }) : this === sc ? makeRect({ top: 0, height: 800 }) : origGBCR.call(this)
        }
        scrollTop = 810
        FakeIO.last!.deliver([...host.querySelectorAll<HTMLElement>('[data-entry-id]')].map((target, i) => ({ target, isIntersecting: i < 2 })))
        await flushMacrotask(30)
        await actClick(host.querySelector<HTMLButtonElement>('.conversation-outline-trigger')!)
        const cur = () => [...document.querySelectorAll<HTMLElement>('.conversation-outline-item.is-current')]
        assert.ok(cur().length === 1 && /conversation-outline-heading-h2/.test(cur()[0]!.className) && /插件宿主/.test(cur()[0]!.textContent ?? ''))
        const scrollTo = async (y: number) => { scrollTop = y; await act(async () => { sc.dispatchEvent(new Event('scroll')); await flushMacrotask(30) }) }
        await scrollTo(1210); assert.ok(cur().length === 1 && /编排引擎/.test(cur()[0]!.textContent ?? ''))
        await scrollTo(0); assert.ok(cur().length === 1 && /微内核/.test(cur()[0]!.textContent ?? '') && document.querySelectorAll('.conversation-outline-human.is-current').length === 0)
      })
    } finally { Element.prototype.getBoundingClientRect = origGBCR; (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = savedIO }

    // 实时计时 + 单轮耗时
    const createdAt = new Date(2026, 10, 10, 14, 0, 0).getTime(), now = Date.now()
    const timeConv = makeConv(20, { status: 'working', runDurationMs: 65_000, runStartedAt: now - 10_100, completionSeq: 2, createdAt, updatedAt: now })
    await withPane(timeConv, [qEntry('1', '第一轮', createdAt), aEntry('2', [{ type: 'text', text: '回答。' }], { timestamp: createdAt + 1000, durationMs: 4200 }), qEntry('3', '第二轮', createdAt + 10_000)], { storeOpts: { locale: 'zh-CN' } }, async (host) => {
      const titleBtn = host.querySelector<HTMLButtonElement>('.pane-title-btn')!
      await actClick(titleBtn)
      const meta = document.querySelector<HTMLElement>('.pane-title-popover-meta')?.textContent ?? ''
      const tm = /累计运行\s*1m(\d{2})s/.exec(meta), cm = /当前运行\s*(\d{2})s/.exec(meta)
      assert.ok(/创建时间/.test(meta) && /2026-11-10 14:00:00/.test(meta) && /已结算轮次/.test(meta) && tm && cm)
      const curSec = Number(cm[1]), totSec = 60 + Number(tm[1])
      assert.ok(curSec >= 10 && curSec < 30 && totSec === 65 + curSec)
      await actClick(titleBtn)
      await actClick(host.querySelector<HTMLButtonElement>('.conversation-outline-trigger')!); await flushMacrotask()
      const om = /共 2 轮 · 累计 1m(\d{2})s/.exec(document.querySelector<HTMLElement>('.conversation-outline-summary')?.textContent ?? '')
      assert.ok(om && 60 + Number(om[1]) >= totSec && 60 + Number(om[1]) < 95)
      assert.equal(document.querySelector<HTMLElement>('.conversation-outline-assistant .conversation-outline-duration')?.textContent, '4.2s')
    })

    // 忽略嵌套卡片标题 + 粗指针触控聚焦
    seedPluginClientModule('builtin:workflow', 'index.tsx', { SubagentToolView: () => e('div', { className: 'stub-nested-md-card' }, e('div', { className: 'msg-ai-body' }, e('h1', null, '嵌套H1'), e('h2', null, '嵌套H2'))) })
    await withFetchStub(seededFetch, async () => {
      await withScrollSpy(async (scrolled) => {
        await withPane(makeConv(21), [qEntry('301', '嵌套'), aEntry('302', [{ type: 'toolCall', id: 'cn', name: 'subagent', arguments: { prompt: 'n' } }, { type: 'text', text: '# 回合主标题\n## 回合子标题' }]), trEntry('303', 'cn', 'subagent')], { storeOpts: { uiContributions: [subagentToolView] } }, async (host) => {
          assert.ok(host.querySelector('.stub-nested-md-card h1'))
          await actClick(host.querySelector<HTMLButtonElement>('.conversation-outline-trigger')!)
          await actClick(outlineItems().find((b) => (b.textContent ?? '').includes('回合子标题'))!)
          assert.equal(scrolled.at(-1)?.textContent, '回合子标题')
        })
      })
    })
    const media = mockMatchMedia((q) => q === '(hover: none) and (pointer: coarse)')
    try {
      await withFetchStub(async () => new Response('[]', { status: 200 }), async () => {
        await withPane(makeConv(22), [qEntry('401', '触控测试')], {}, async (host) => {
          await actClick(host.querySelector<HTMLButtonElement>('.conversation-outline-trigger')!)
          const pop = document.querySelector<HTMLElement>('.conversation-outline-popover')!
          assert.ok(document.activeElement === pop && document.activeElement !== pop.querySelector('input'))
        })
      })
    } finally { media.restore() }
  })

  test('键盘导航：Mod+G、IME 保护、loadEarlier 不劫持 Enter、Home/End、Esc 先清搜索、跳转聚焦与重命名 Esc 隔离', async () => {
    const entries: ConversationEntry[] = [
      qEntry('501', '第一问：网络排查', 1000),
      aEntry('502', [{ type: 'thinking', thinking: '思考' }, { type: 'text', text: '# 诊断结论\n\n[详细表格](#详细表格)\n\n## 详细表格\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n```ts\nconst x = 1\n```' }]),
      { id: '503', kind: 'pi.compaction', model: [{ role: 'user', content: '精简摘要' }] },
      qEntry('504', '第二问：性能分析', 2000),
    ]
    let loadEarlierCalls = 0
    await withPane(makeConv(23), entries, { detailExtra: { nextCursor: 'older' }, panel: 'primary', storeOpts: { actionOverrides: { loadEarlierEntries: async () => { loadEarlierCalls += 1 } } } }, async (host) => {
      assert.deepEqual([host.querySelector<HTMLElement>('.msg-md-table-scroll')?.tabIndex, host.querySelector<HTMLElement>('.code-block-pre')?.tabIndex], [0, 0])
      const discs = [...host.querySelectorAll<HTMLButtonElement>('button[aria-expanded="false"]')]
      await act(async () => { discs.forEach((b) => b.click()) })
      assert.deepEqual([host.querySelector<HTMLElement>('.thinking-expanded-body')?.tabIndex, host.querySelector<HTMLElement>('.context-divider-expanded')?.tabIndex], [0, 0])

      await withScrollSpy(async () => {
        await actClick(host.querySelector<HTMLAnchorElement>('a[href^="#"]')!)
        assert.ok(document.activeElement === host.querySelector('h2'))

        const fire = (panel: string) => act(async () => { window.dispatchEvent(new CustomEvent('helmx:shortcut', { detail: { action: 'toggle-outline', panel } })) })
        await fire('split'); assert.ok(!document.querySelector('.conversation-outline-popover'))
        await fire('primary')
        const pop = document.querySelector<HTMLElement>('.conversation-outline-popover')!
        const input = pop.querySelector<HTMLInputElement>('input')!, opts = () => outlineItems(pop)

        await actKey(input, 'Home'); assert.equal(opts()[0]!.getAttribute('aria-selected'), 'true')
        await actKey(input, 'End'); assert.equal(opts().at(-1)!.getAttribute('aria-selected'), 'true')
        await act(async () => { opts()[1]!.focus() }); assert.equal(opts()[1]!.getAttribute('aria-selected'), 'true')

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
          await actClick([...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => (el.textContent ?? '').includes('Rename'))!)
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
    const failedToolResult: ConversationEntry = { id: '702r', kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'c-err', toolName: 'subagent', isError: true, content: [{ type: 'text', text: 'boom' }] }] }
    // Turn 1 ends with a failed tool call that still has a final answer (only the card is marked);
    // turn 2 fails as a whole without any content (the turn-level badge path).
    const nodes = buildConversationOutline(buildTimelineItems([
      qEntry('701', '巡检'), aEntry('702', [{ type: 'toolCall', id: 'c-err', name: 'subagent', arguments: { prompt: '检查' } }, { type: 'text', text: '最终回答' }]), failedToolResult,
      qEntry('703', '重试'), aEntry('704', [{ type: 'toolCall', id: 'c-last', name: 'bash', arguments: { command: 'ls' } }]), trEntry('704r', 'c-last', 'bash'),
    ], { toolViews: [{ pluginId: 'builtin:workflow', spec: { id: 'subagent-card', toolNames: ['subagent'], replaceRow: true } }] }), { latestAssistantTurnFailed: true }, enT)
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
      assert.match(card.querySelector('.conversation-outline-item-label')?.textContent ?? '', /subagent/)
      // The turn-level failure keeps its own explicit badge on the assistant row.
      const failedTurn = [...host.querySelectorAll<HTMLElement>('.conversation-outline-assistant')].find((el) => el.querySelector('.conversation-outline-status-badge') !== null)
      assert.deepEqual([failedTurn?.querySelector('.conversation-outline-item-label')?.textContent, failedTurn?.querySelector('.conversation-outline-status-badge')?.textContent], ['This turn failed', 'Failed'])
    })
  })

  test('窄屏把大纲收进 ··· 菜单：无内容不占位，触发器隐藏后 Mod+G 仍认领，菜单项打开浮层且关闭后焦点回到更多按钮', async () => {
    const entries: ConversationEntry[] = [
      qEntry('601', '第一问：编排排查', 1000),
      aEntry('602', [{ type: 'text', text: '## 诊断结论\n\n回答正文' }]),
    ]
    await withPane(makeConv(24), entries, { panel: 'primary' }, async (host) => {
      const trigger = host.querySelector<HTMLButtonElement>('.conversation-outline-trigger')!
      const moreBtn = host.querySelector<HTMLButtonElement>('.pane-more-menu button')!
      assert.ok(trigger !== null && moreBtn !== null)
      const openState = () => trigger.getAttribute('aria-expanded')
      const fire = () => act(async () => { window.dispatchEvent(new CustomEvent('helmx:shortcut', { detail: { action: 'toggle-outline', panel: 'primary' } })) })

      // The narrow-pane CSS rule folds the trigger away; Mod+G keeps claiming through the visible `···` anchor.
      trigger.style.display = 'none'
      await fire()
      assert.deepEqual([openState(), document.querySelector('.conversation-outline-popover') !== null], ['true', true])
      await actKey(document.activeElement!, 'Escape')
      await flushMacrotask()
      assert.deepEqual([openState(), document.activeElement === moreBtn], ['false', true])
      // A hidden trigger AND a hidden anchor (collapsed stage) never claim the key.
      moreBtn.style.display = 'none'
      await fire()
      assert.equal(openState(), 'false')

      // The `···` menu carries the outline with its turn count and opens the same popover.
      moreBtn.style.display = ''
      await act(async () => { moreBtn.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })); moreBtn.click() })
      const outlineItem = [...document.body.querySelectorAll<HTMLElement>('.pane-more-popover [role="menuitem"]')].find((el) => el.classList.contains('conv-more-outline-item'))!
      assert.ok(outlineItem !== null && outlineItem.querySelector('.badge')?.textContent === '1')
      await actClick(outlineItem)
      assert.deepEqual([openState(), document.querySelector('.conversation-outline-popover [role="listbox"]') !== null], ['true', true])
      await flushMacrotask()
      assert.ok(document.activeElement === document.querySelector('.conversation-outline-popover input'), 'the menu does not pull focus back from the outline search')
      await actKey(document.activeElement!, 'Escape')
      await flushMacrotask()
      assert.deepEqual([openState(), document.activeElement === moreBtn, document.querySelector('.pane-more-popover') === null], ['false', true, true])

      // A pointer interaction that already focused another control (e.g. the composer) closes the
      // outline without pulling focus back to the `···` button.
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

    // No outline content: the trigger and the menu item both stay out of the way.
    await withPane(makeConv(25), [], { panel: 'primary' }, async (host) => {
      assert.ok(host.querySelector('.conversation-outline-trigger') === null)
      const moreBtn = host.querySelector<HTMLButtonElement>('.pane-more-menu button')!
      await act(async () => { moreBtn.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })); moreBtn.click() })
      assert.ok(![...document.body.querySelectorAll('[role="menuitem"]')].some((el) => el.classList.contains('conv-more-outline-item')))
    })
  })
})
