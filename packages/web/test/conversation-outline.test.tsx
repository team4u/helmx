import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationEntry, ConversationSummary } from '@helmx/protocol'
import { createWebTranslator } from '../src/i18n/catalog.js'
import {
  buildConversationOutline,
  buildMarkdownOutline,
  countOutlineTurns,
  extractMarkdownHeadingLines,
  extractMarkdownHeadings,
  filterOutlineNodes,
  resolveActiveOutlineEntryId,
  stripInlineMarkdown,
  summarizeOutlineText,
} from '../src/conversation/outline-model.js'
import { buildTimelineItems } from '../src/conversation/timeline-model.js'
import { resetServerClock } from '../src/lib/server-clock.js'
import { seedPluginClientModule } from '../src/lib/plugin-client.js'
import { actClick, actKey, actType, flushMacrotask, withMountedRoot } from './helpers/dom-harness.js'
import { withFetchStub } from './helpers/fetch-stub.js'
import { makeConversation } from './helpers/fixtures.js'
import { HelmxExternalStoreContext, makeTestStore } from './helpers/store.js'
type MockStoreOptions = Parameters<typeof makeTestStore>[0]

const enT = createWebTranslator('en')
Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { ConversationPane } = await import('../src/conversation/ConversationPane.js')
const { ConversationOutlinePopover } = await import('../src/conversation/ConversationOutlinePopover.js')
const e = React.createElement

const qEntry = (
  id: string,
  text: string,
  createdAt = 1000,
  extra: Record<string,
  unknown> = {},
): ConversationEntry => ({
  id,
  kind: 'helmx.input',
  data: { id: `in-${id}`, text, origin: 'human', ...extra },
  createdAt,
})
const aEntry = (id: string, content: unknown[], extra: Record<string, unknown> = {}): ConversationEntry => ({
  id,
  kind: 'pi.assistant',
  model: [{ role: 'assistant', ...extra, content }],
})
const trEntry = (id: string, toolCallId: string, toolName: string, text = '完成'): ConversationEntry => ({
  id,
  kind: 'pi.tool-result',
  model: [{ role: 'toolResult', toolCallId, toolName, content: [{ type: 'text', text }] }],
})
const makeConv = (id: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConversation(id, { title: '长对话压测', cwd: '/tmp', model: 'faux/model', completionSeq: 2, ...overrides })

const seededFetch: typeof fetch = async () => new Response('', { headers: { 'x-helmx-client-hash': 'seeded' } })
const outlineItems = (scope: ParentNode = document): HTMLButtonElement[] => [
  ...scope.querySelectorAll<HTMLButtonElement>('.conversation-outline-item'),
]

async function withScrollSpy<T>(fn: (scrolled: HTMLElement[]) => Promise<T>): Promise<T> {
  const scrolled: HTMLElement[] = []
  const orig = HTMLElement.prototype.scrollIntoView
  HTMLElement.prototype.scrollIntoView = function () {
    scrolled.push(this)
  }
  try {
    return await fn(scrolled)
  } finally {
    HTMLElement.prototype.scrollIntoView = orig
  }
}

async function withPane(
  conv: ConversationSummary,
  entries: ConversationEntry[],
  opts: {
    storeOpts?: MockStoreOptions
    detailExtra?: Record<string, unknown>
    panel?: string
    onStore?: (store: ReturnType<typeof makeTestStore>) => void
  },
  fn: (host: HTMLElement, store: ReturnType<typeof makeTestStore>) => Promise<void>,
): Promise<void> {
  const store = makeTestStore({
    conversations: [conv],
    conversationDetails: { [conv.id]: { ...conv, entries, ...opts.detailExtra } },
    ...opts.storeOpts,
  })
  opts.onStore?.(store)
  await withMountedRoot(
    e(HostStoreProviders, { value: store }, e(ConversationPane, { conversationId: conv.id })),
    async ({ host }) => {
      if (opts.panel) host.setAttribute('data-helmx-panel', opts.panel)
      await fn(host, store)
    },
  )
}

describe('conversation-outline', () => {
  afterEach(() => {
    resetServerClock()
  })

  // ---------------------------------------------------------------------------
  // 1. outline-model 纯函数测试
  // ---------------------------------------------------------------------------

  test('stripInlineMarkdown 与 summarizeOutlineText：清理行内格式、取首个非空行并回退附件计数', () => {
    assert.equal(stripInlineMarkdown('**加粗** 与 `code` 及 [链接](https://example.com)'), '加粗 与 code 及 链接')
    assert.equal(summarizeOutlineText('\n\n# 第一行标题\n第二行正文', 0, enT), '第一行标题')
    assert.equal(summarizeOutlineText('- 列表首项\n第二行', 0, enT), '列表首项')
    assert.equal(summarizeOutlineText('   ', 2, enT), '[attachment ×2]')
    assert.equal(summarizeOutlineText('', 0, enT), '(empty message)')
  })

  test('buildMarkdownOutline：为 Markdown H1~H3 生成稳定定位节点', () => {
    assert.deepEqual(buildMarkdownOutline('# 总览\n\n## 安装\n\n### 验证\n#### 细节'), [
      {
        kind: 'heading',
        key: 'outline:markdown:0',
        entryId: 'markdown-preview',
        headingIndex: 0,
        level: 1,
        text: '总览',
      },
      {
        kind: 'heading',
        key: 'outline:markdown:1',
        entryId: 'markdown-preview',
        headingIndex: 1,
        level: 2,
        text: '安装',
      },
      {
        kind: 'heading',
        key: 'outline:markdown:2',
        entryId: 'markdown-preview',
        headingIndex: 2,
        level: 3,
        text: '验证',
      },
    ])
  })

  test('extractMarkdownHeadings：提取 H1~H3 并严格跳过代码块围栏内的 # 注释', () => {
    const md = [
      '# 架构总览',
      '一些介绍文字',
      '```bash',
      '# 这是 bash 注释，绝不能当成标题',
      'echo "hello"',
      '```',
      '## 核心模块 `kernel`',
      '~~~python',
      '## python comment',
      '~~~',
      '### 1. 状态机设计 ###',
      '> ### 引用中的章节',
      '#### H4 粒度过细不提取',
    ].join('\n')

    assert.deepEqual(extractMarkdownHeadings(md), [
      { level: 1, text: '架构总览' },
      { level: 2, text: '核心模块 kernel' },
      { level: 3, text: '1. 状态机设计' },
      { level: 3, text: '引用中的章节' },
    ])
    assert.deepEqual(extractMarkdownHeadingLines(md), [1, 7, 11, 12])
    assert.deepEqual(extractMarkdownHeadingLines(''), [])
  })

  test('extractMarkdownHeadings 与 AST 同源：支持 Setext 标题、4 反引号嵌套围栏与缩进代码块过滤', () => {
    const md = [
      'Setext 一级标题',
      '===',
      '',
      '````markdown',
      '```bash',
      '# 嵌套围栏内的伪标题绝不能被提取',
      '```',
      '````',
      '',
      '    # 缩进代码块内的伪标题',
      '',
      'Setext 二级标题',
      '---',
      '',
      '## 正常 ATX 标题',
    ].join('\n')

    assert.deepEqual(extractMarkdownHeadings(md), [
      { level: 1, text: 'Setext 一级标题' },
      { level: 2, text: 'Setext 二级标题' },
      { level: 2, text: '正常 ATX 标题' },
    ])
    assert.deepEqual(extractMarkdownHeadingLines(md), [1, 12, 15])
    assert.deepEqual(
      buildMarkdownOutline(md).map((n) => [n.headingIndex, n.level, n.text]),
      [
        [0, 1, 'Setext 一级标题'],
        [1, 2, 'Setext 二级标题'],
        [2, 2, '正常 ATX 标题'],
      ],
    )
  })

  test('buildConversationOutline 与 filterOutlineNodes：构建完整树、支持关键词过滤与父提问保留', () => {
    const entries: ConversationEntry[] = [
      qEntry('1', '帮我分析数据库慢查询\n附上日志', 1000),
      aEntry('2', [{ type: 'text', text: '# 慢查询根因\n\n## 索引缺失分析\n正文内容' }]),
      { id: '3', kind: 'pi.reset', data: { handoff: '已重置' } },
      qEntry('4', '接下来优化 Redis 缓存策略', 2000),
      aEntry('5', [{ type: 'text', text: '## 缓存过期与淘汰策略' }]),
    ]

    const nodes = buildConversationOutline(buildTimelineItems(entries), undefined, enT)
    assert.equal(countOutlineTurns(nodes), 2)
    assert.deepEqual(
      nodes.map((n) =>
        n.kind === 'human'
          ? `Q#${n.turnIndex}:${n.label}`
          : n.kind === 'heading'
            ? `H${n.level}:${n.text}`
            : n.kind === 'divider'
              ? `D:${n.divider}`
              : `${n.kind}:${n.label}`,
      ),
      [
        'Q#1:帮我分析数据库慢查询',
        'H1:慢查询根因',
        'H2:索引缺失分析',
        'D:reset',
        'Q#2:接下来优化 Redis 缓存策略',
        'H2:缓存过期与淘汰策略',
      ],
    )

    assert.deepEqual(
      filterOutlineNodes(nodes, { mode: 'questions' }).map((n) => n.kind),
      ['human', 'divider', 'human'],
    )
    assert.deepEqual(
      filterOutlineNodes(nodes, { mode: 'dialogue' }).map((n) => n.kind),
      ['human', 'heading', 'heading', 'divider', 'human', 'heading'],
    )
    assert.deepEqual(
      filterOutlineNodes(nodes, { query: '索引缺失' }).map((n) =>
        n.kind === 'human' ? `Q#${n.turnIndex}` : n.kind === 'heading' ? n.text : n.kind,
      ),
      ['Q#1', '索引缺失分析'],
    )

    const byFullText = filterOutlineNodes(nodes, { query: '附上日志' })
    assert.equal(byFullText.length, 1)
    assert.equal(byFullText[0]?.kind, 'human')
    assert.equal(byFullText[0]?.entryId, '1')

    const byTurnTag = filterOutlineNodes(nodes, { query: '#2' })
    assert.equal(byTurnTag.length, 1)
    assert.equal(byTurnTag[0]?.entryId, '4')
  })

  test('buildConversationOutline：pending=true 的精简分割线标注为「正在精简上下文…」，已落库精简仍为「上下文已精简」', () => {
    const entries: ConversationEntry[] = [
      qEntry('1', '旧问题', 1000),
      { id: '2', kind: 'pi.compaction', model: [{ role: 'user', content: '摘要' }] },
    ]
    const dividers = buildConversationOutline(buildTimelineItems(entries, { compacting: true }), undefined, enT).filter(
      (n) => n.kind === 'divider',
    )
    assert.equal(dividers.length, 2)
    assert.equal(dividers[0]!.label, 'Context compacted')
    assert.equal(dividers[1]!.label, 'Compacting context…')
    assert.equal(dividers[1]!.entryId, 'compacting:live')
  })

  test('resolveActiveOutlineEntryId：按滚动基准线推导当前激活条目', () => {
    assert.equal(resolveActiveOutlineEntryId([]), undefined)
    assert.equal(
      resolveActiveOutlineEntryId(
        [
          { entryId: '1', top: 120 },
          { entryId: '2', top: 400 },
        ],
        96,
      ),
      '1',
    )
    assert.equal(
      resolveActiveOutlineEntryId(
        [
          { entryId: '1', top: -320 },
          { entryId: '2', top: 40 },
          { entryId: '4', top: 260 },
        ],
        96,
      ),
      '2',
    )
  })

  // ---------------------------------------------------------------------------
  // 2. ConversationPane 大纲浮层 DOM 交互与滚动定位测试
  // ---------------------------------------------------------------------------

  test('ConversationPane 顶栏渲染大纲按钮，打开浮层后支持搜索过滤与点击滚动定位目标消息/章节', async () => {
    const entries: ConversationEntry[] = [
      qEntry('101', '第一个问题：如何配置节点隧道？', 1000),
      aEntry('102', [{ type: 'text', text: '# 隧道配置指南\n正文一\n## 端口转发命令\n正文二' }]),
      qEntry('103', '第二个问题：如何排查插件加载失败？', 2000),
      aEntry('104', [{ type: 'text', text: '排查步骤如下。' }]),
    ]

    await withPane(makeConv(10), entries, {}, async (host) => {
      const triggerBtn = document.querySelector<HTMLButtonElement>('.conversation-outline-trigger')
      assert.ok(triggerBtn, '会话非空时顶栏应渲染大纲按钮')
      assert.match(triggerBtn.textContent ?? '', /Outline/)
      assert.match(triggerBtn.textContent ?? '', /2/)

      await actClick(triggerBtn)
      assert.ok(document.querySelector('.conversation-outline-popover'), '点击后应展开会话大纲浮层')
      const options = outlineItems()
      assert.equal(options.length, 5, '应渲染 2 条提问 + 2 条 Markdown 标题 + 1 条助手正文摘要（无标题回合）')

      await withScrollSpy(async (scrolled) => {
        const h2Option = options.find((btn) => (btn.textContent ?? '').includes('端口转发命令'))
        assert.ok(h2Option, '大纲列表应包含「端口转发命令」H2 标题项')
        await actClick(h2Option)

        assert.ok(scrolled.length > 0, '点击大纲项应触发 scrollIntoView')
        const last = scrolled.at(-1)!
        assert.equal(last.tagName.toLowerCase(), 'h2', '点击子标题应精确滚动到对应 <h2> DOM 节点')
        assert.match(last.textContent ?? '', /端口转发命令/)
        assert.ok(
          host.querySelector<HTMLElement>('[data-entry-id="102"]')?.className.includes('entry-highlighted'),
          '目标回合容器应触发 entry-highlighted 高亮动效',
        )
      })
    })
  })

  test('ConversationPane 大纲业务卡节点：tool.view 卡经 cardId 二级锚精确定位卡片 DOM，plugin-card 按 entryId 定位', async () => {
    seedPluginClientModule('builtin:workflow', 'index.tsx', {
      SubagentToolView: () => e('div', { className: 'stub-subagent-card' }, 'subagent stub'),
      BackgroundReportCard: () => e('div', { className: 'stub-report-card' }, 'report stub'),
    })
    const entries: ConversationEntry[] = [
      qEntry('201', '派子代理调研Outline现状', 1000),
      aEntry('202', [{ type: 'toolCall', id: 'call-1', name: 'subagent', arguments: { prompt: '调研Outline现状' } }]),
      trEntry('203', 'call-1', 'subagent'),
      qEntry('204', '后台子代理任务已结算。以下为运行 abc123 的结果数据。', 3000, {
        origin: 'agent',
        whenBusy: 'followUp',
        meta: { renderer: 'workflow:background-report', backgroundRunId: 'abc123', kind: 'subagent_report' },
      }),
    ]
    const uiContributions = [
      {
        pluginId: 'builtin:workflow',
        surface: 'tool.view',
        spec: {
          id: 'subagent-card',
          toolNames: ['subagent'],
          replaceRow: true,
          client: { module: 'index.tsx', export: 'SubagentToolView' },
        },
      },
      {
        pluginId: 'builtin:workflow',
        surface: 'timeline.renderer',
        spec: {
          id: 'background-report',
          kinds: ['helmx.input'],
          matchMeta: { renderer: 'workflow:background-report' },
          client: { module: 'index.tsx', export: 'BackgroundReportCard' },
        },
      },
    ]

    await withFetchStub(seededFetch, async () => {
      await withPane(makeConv(11), entries, { storeOpts: { uiContributions } }, async (host) => {
        assert.ok(
          host.querySelector('[data-outline-card-id="tool:call-1"]'),
          '顶层 tool.view 卡片 DOM 应携带 data-outline-card-id 二级锚',
        )
        await actClick(document.querySelector<HTMLButtonElement>('.conversation-outline-trigger')!)

        const modeButtons = [
          ...document.querySelectorAll<HTMLButtonElement>('.conversation-outline-mode .segmented-control-btn'),
        ]
        assert.deepEqual(
          modeButtons.map((b) => b.textContent?.trim()),
          ['Conversation', 'Questions only', 'All'],
        )
        assert.equal(modeButtons[0]?.getAttribute('aria-selected'), 'true', '默认激活「对话」模式')
        const kindOf = (b: HTMLElement) =>
          b.className.match(/conversation-outline-(human|assistant|heading|card|divider)/)?.[1]
        assert.deepEqual(outlineItems().map(kindOf), ['human'], '「对话」模式默认过滤业务卡，仅保留人工提问')

        const allModeBtn = modeButtons.find((b) => b.textContent?.trim() === 'All')
        assert.ok(allModeBtn, '应提供「全部」切换按钮')
        await actClick(allModeBtn)
        const options = outlineItems()
        assert.deepEqual(
          options.map(kindOf),
          ['human', 'card', 'card'],
          '「全部」模式应包含提问 + subagent 业务卡 + 背景汇报卡（无空 assistant 节点）',
        )

        await withScrollSpy(async (scrolled) => {
          const subagentOpt = options.find((b) => (b.textContent ?? '').includes('subagent：调研Outline现状'))
          assert.ok(subagentOpt, '大纲应包含 subagent 业务卡节点（toolName + 入参摘要）')
          await actClick(subagentOpt)
          assert.equal(
            scrolled.at(-1)!.getAttribute('data-outline-card-id'),
            'tool:call-1',
            '应精确滚动到二级锚标记的卡片 DOM',
          )
          assert.ok(
            host.querySelector<HTMLElement>('[data-entry-id="202"]')?.className.includes('entry-highlighted'),
            '所属回合容器应触发 entry-highlighted 高亮',
          )

          await actClick(document.querySelector<HTMLButtonElement>('.conversation-outline-trigger')!)
          const reportOpt = outlineItems().find((b) => (b.textContent ?? '').includes('后台子代理任务已结算'))
          assert.ok(reportOpt, '大纲应包含背景汇报 plugin-card 节点')
          await actClick(reportOpt)
          const reportScrolled = scrolled.at(-1)!
          assert.equal(reportScrolled.getAttribute('data-entry-id'), '204', 'plugin-card 应按自身 entryId 定位包装容器')
          assert.ok(reportScrolled.querySelector('.stub-report-card') !== null, '定位目标内应包含插件卡片')
        })
      })
    })
  })

  test('ConversationOutlinePopover 三态切换：默认「对话」过滤非人工/卡片，切「仅提问」与「全部」精准生效；showModeToggle=false 保持全量展示', async () => {
    const items = buildTimelineItems(
      [
        qEntry('1', '人类第一问', 1000),
        aEntry('2', [
          { type: 'text', text: '# 一级结论\n内容详情' },
          { type: 'toolCall', id: 'c1', name: 'subagent', arguments: { prompt: '执行巡检' } },
        ]),
        trEntry('2r', 'c1', 'subagent'),
        qEntry('3', '后台代理触发输入', 2000, { origin: 'agent' }),
        { id: '4', kind: 'pi.compaction', model: [{ role: 'user', content: '摘要' }] },
      ],
      {
        toolViews: [
          { pluginId: 'builtin:workflow', spec: { id: 'subagent-card', toolNames: ['subagent'], replaceRow: true } },
        ],
      },
    )
    const nodes = buildConversationOutline(items, undefined, enT)
    const store = makeTestStore()
    const renderPopover = (showModeToggle: boolean) =>
      e(
        HelmxExternalStoreContext.Provider,
        { value: store },
        e(ConversationOutlinePopover, {
          nodes,
          showModeToggle,
          portalled: false,
          forceMount: true,
          onSelectTarget: () => {},
        }),
      )

    await withMountedRoot(renderPopover(true), async ({ host, rerender }) => {
      await actClick(host.querySelector<HTMLButtonElement>('.conversation-outline-trigger')!)
      const toggleBtns = [
        ...host.querySelectorAll<HTMLButtonElement>('.conversation-outline-mode .segmented-control-btn'),
      ]
      assert.deepEqual(
        toggleBtns.map((b) => b.textContent?.trim()),
        ['Conversation', 'Questions only', 'All'],
      )
      assert.equal(toggleBtns[0]?.getAttribute('aria-selected'), 'true')

      const labels = (): string[] => outlineItems(host).map((el) => el.textContent ?? '')
      assert.equal(labels().length, 3)
      assert.match(labels()[0]!, /人类第一问/)
      assert.match(labels()[1]!, /一级结论/)
      assert.match(labels()[2]!, /Context compacted/)

      await actClick(toggleBtns[1]!)
      assert.equal(toggleBtns[1]?.getAttribute('aria-selected'), 'true')
      assert.equal(labels().length, 2)
      assert.match(labels()[0]!, /人类第一问/)
      assert.match(labels()[1]!, /Context compacted/)

      await actClick(toggleBtns[2]!)
      assert.equal(toggleBtns[2]?.getAttribute('aria-selected'), 'true')
      assert.equal(labels().length, 5)
      assert.ok(labels().some((t) => t.includes('subagent：执行巡检')))
      assert.ok(labels().some((t) => t.includes('后台代理触发输入')))

      await rerender(renderPopover(false))
      assert.ok(host.querySelector('.conversation-outline-mode') === null)
      assert.equal(labels().length, 5)
    })
  })

  test('ConversationPane 大纲当前项粒度：同一回合多个标题仅「当前读到的标题节」一个 is-current，滚动推进时随之移动且父提问不铺底色', async () => {
    class FakeIO {
      static instances: FakeIO[] = []
      readonly targets = new Set<Element>()
      disconnected = false
      constructor(private readonly cb: (entries: unknown[]) => void) {
        FakeIO.instances.push(this)
      }
      observe(target: Element): void {
        this.targets.add(target)
      }
      unobserve(): void {}
      disconnect(): void {
        this.disconnected = true
      }
      deliver(entries: Array<{ target: Element; isIntersecting: boolean }>): void {
        this.cb(entries.map((entry) => ({ ...entry, intersectionRatio: entry.isIntersecting ? 1 : 0 })))
      }
    }
    const entries: ConversationEntry[] = [
      qEntry('101', '介绍内核架构', 1000),
      aEntry('102', [{ type: 'text', text: '# 微内核\n正文一\n## 插件宿主\n正文二\n## 编排引擎\n正文三' }]),
      qEntry('103', '继续深入', 2000),
      aEntry('104', [{ type: 'text', text: '后续回答\n'.repeat(600) }]),
    ]
    const savedIO = (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver
    ;(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver =
      FakeIO as unknown as typeof IntersectionObserver
    const origGBCR = Element.prototype.getBoundingClientRect
    let scrollTop = 0
    const headingDocTops = new Map<Element, number>()

    try {
      await withPane(makeConv(12), entries, {}, async (host) => {
        const scroller = host.querySelector<HTMLElement>('.timeline-scroll')!
        const headings =
          [...host.querySelectorAll<HTMLElement>(
            '[data-entry-id="102"] .msg-ai-body h1, [data-entry-id="102"] .msg-ai-body h2'
          )]
        assert.equal(headings.length, 3, '回合内渲染三个标题 DOM')
        ;[600, 900, 1300].forEach((top, i) => headingDocTops.set(headings[i]!, top))
        Object.defineProperties(scroller, {
          scrollHeight: { configurable: true, get: () => 12000 },
          clientHeight: { configurable: true, get: () => 800 },
          scrollTop: {
            configurable: true,
            get: () => scrollTop,
            set: (v: number) => {
              scrollTop = Math.max(0, Math.min(v, 11200))
            },
          },
        })
        Element.prototype.getBoundingClientRect = function (this: Element): DOMRect {
          const base = headingDocTops.get(this)
          if (base !== undefined) {
            const top = base - scrollTop
            return {
              top,
              bottom: top + 28,
              left: 0,
              right: 0,
              width: 0,
              height: 28,
              x: 0,
              y: top,
              toJSON: () => ({}),
            } as DOMRect
          }
          if (this === scroller) {
            return {
              top: 0,
              bottom: 800,
              left: 0,
              right: 0,
              width: 0,
              height: 800,
              x: 0,
              y: 0,
              toJSON: () => ({}),
            } as DOMRect
          }
          return origGBCR.call(this)
        }
        scrollTop = 810
        const wrappers = [...host.querySelectorAll<HTMLElement>('[data-entry-id]')]
        FakeIO.instances.at(-1)!.deliver(wrappers.map((target, i) => ({ target, isIntersecting: i < 2 })))
        await flushMacrotask(30)

        await actClick(host.querySelector<HTMLButtonElement>('.conversation-outline-trigger')!)
        const currentItems = (): HTMLElement[] => [
          ...document.querySelectorAll<HTMLElement>('.conversation-outline-item.is-current'),
        ]
        assert.equal(currentItems().length, 1, '任何时刻至多一个 is-current（根因回归：同回合三标题不再一起高亮）')
        assert.match(currentItems()[0]!.className, /conversation-outline-heading-h2/)
        assert.match(currentItems()[0]!.textContent ?? '', /插件宿主/)

        const scrollTo = async (y: number): Promise<void> => {
          scrollTop = y
          await act(async () => {
            scroller.dispatchEvent(new Event('scroll'))
            await new Promise((resolve) => setTimeout(resolve, 30))
          })
        }

        await scrollTo(1210)
        assert.equal(currentItems().length, 1)
        assert.match(currentItems()[0]!.textContent ?? '', /编排引擎/)

        await scrollTo(0)
        assert.equal(currentItems().length, 1)
        assert.match(currentItems()[0]!.textContent ?? '', /微内核/)
        assert.equal(
          document.querySelectorAll('.conversation-outline-human.is-current').length,
          0,
          '助手回合激活时父提问行不高亮',
        )
      })
    } finally {
      Element.prototype.getBoundingClientRect = origGBCR
      ;(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = savedIO
    }
  })

  test('ConversationPane 顶栏浮层展示创建时间/累计运行/已结算轮次/实时计时，大纲顶栏与助手行展示单轮与累计耗时', async () => {
    resetServerClock()
    const createdAt = new Date(2026, 10, 10, 14, 0, 0).getTime()
    const now = Date.now()
    const conv = makeConv(20, {
      status: 'working',
      runDurationMs: 65_000,
      runStartedAt: now - 10_100,
      completionSeq: 2,
      createdAt,
      updatedAt: now,
    })
    const entries: ConversationEntry[] = [
      qEntry('1', '第一轮问题', createdAt),
      aEntry('2', [{ type: 'text', text: '第一轮纯正文回答。' }], { timestamp: createdAt + 1000, durationMs: 4200 }),
      qEntry('3', '第二轮问题', createdAt + 10_000),
    ]

    await withPane(conv, entries, { storeOpts: { locale: 'zh-CN' } }, async (host) => {
      const titleBtn = host.querySelector<HTMLButtonElement>('.pane-title-btn')!
      assert.ok(titleBtn !== null)
      await actClick(titleBtn)
      const metaText = document.querySelector<HTMLElement>('.pane-title-popover-meta')?.textContent ?? ''
      assert.ok(metaText.length > 0, 'title metadata popover opens')
      assert.match(metaText, /创建时间/)
      assert.match(metaText, /2026-11-10 14:00:00/)
      const totalMatch = /累计运行\s*1m(\d{2})s/.exec(metaText)
      const currentMatch = /当前运行\s*(\d{2})s/.exec(metaText)
      assert.ok(totalMatch !== null, `expected live cumulative duration in title metadata, got: ${metaText}`)
      assert.ok(currentMatch !== null, `expected live current-turn duration in title metadata, got: ${metaText}`)
      const currentSec = Number(currentMatch[1])
      const totalSec = 60 + Number(totalMatch[1])
      assert.ok(currentSec >= 10 && currentSec < 30, `current run seconds out of expected live range: ${currentSec}`)
      assert.equal(totalSec, 65 + currentSec, 'cumulative duration equals settled 65s plus live current run')
      assert.match(metaText, /已结算轮次/)
      assert.match(metaText, /2/)

      await actClick(titleBtn)
      await actClick(host.querySelector<HTMLButtonElement>('.conversation-outline-trigger')!)
      await flushMacrotask()
      const outlineSummaryText = document.querySelector<HTMLElement>('.conversation-outline-summary')?.textContent ?? ''
      const outlineTotalMatch = /共 2 轮 · 累计 1m(\d{2})s/.exec(outlineSummaryText)
      assert.ok(outlineTotalMatch !== null, `expected cumulative summary in outline header, got: ${outlineSummaryText}`)
      const outlineTotalSec = 60 + Number(outlineTotalMatch[1])
      assert.ok(
        outlineTotalSec >= totalSec && outlineTotalSec < 95,
        `outline cumulative seconds (${outlineTotalSec}) should track live total (>= ${totalSec}, < 95)`,
      )

      const assistantDuration = document.querySelector<HTMLElement>(
        '.conversation-outline-assistant .conversation-outline-duration',
      )
      assert.ok(assistantDuration !== null, 'settled assistant outline row renders turn duration')
      assert.equal(assistantDuration.textContent, '4.2s')
    })
  })

  test('ConversationPane 大纲仅索引 .msg-ai-block 直接子代 .msg-ai-body 标题，忽略嵌套卡片内的标题', async () => {
    seedPluginClientModule('builtin:workflow', 'index.tsx', {
      SubagentToolView: () =>
        e(
          'div',
          { className: 'stub-nested-md-card' },
          e('div', { className: 'msg-ai-body' }, e('h1', null, '嵌套卡片H1'), e('h2', null, '嵌套卡片H2')),
        ),
    })
    const entries: ConversationEntry[] = [
      qEntry('301', '带嵌套卡片的回合', 1000),
      aEntry('302', [
        { type: 'toolCall', id: 'call-nested', name: 'subagent', arguments: { prompt: 'nested' } },
        { type: 'text', text: '# 回合主标题\n正文一\n## 回合子标题\n正文二' },
      ]),
      trEntry('303', 'call-nested', 'subagent', 'done'),
    ]
    const uiContributions = [
      {
        pluginId: 'builtin:workflow',
        surface: 'tool.view',
        spec: {
          id: 'subagent-card',
          toolNames: ['subagent'],
          replaceRow: true,
          client: { module: 'index.tsx', export: 'SubagentToolView' },
        },
      },
    ]

    await withFetchStub(seededFetch, async () => {
      await withScrollSpy(async (scrolled) => {
        await withPane(makeConv(21), entries, { storeOpts: { uiContributions } }, async (host) => {
          assert.ok(host.querySelector('.stub-nested-md-card h1') !== null, '嵌套卡片内确实存在标题 DOM')
          await actClick(host.querySelector<HTMLButtonElement>('.conversation-outline-trigger')!)
          const h2Opt = outlineItems().find((b) => (b.textContent ?? '').includes('回合子标题'))
          assert.ok(h2Opt, '大纲列表应包含「回合子标题」')
          await actClick(h2Opt)
          const last = scrolled.at(-1)
          assert.ok(last !== undefined, '点击大纲子标题应触发滚动')
          assert.equal(last.textContent, '回合子标题', '必须定位到回合自身 H2，绝不能被嵌套卡片的 H1/H2 偏移错位')
        })
      })
    })
  })

  test('粗指针触控环境打开大纲浮层时聚焦浮层容器而非搜索框，避免弹出软键盘', async () => {
    const origMatchMedia = window.matchMedia
    window.matchMedia = ((query: string) => ({
      matches: query === '(hover: none) and (pointer: coarse)',
      media: query,
      onchange: null,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      dispatchEvent: () => false,
    })) as typeof window.matchMedia

    try {
      await withFetchStub(async () => new Response('[]', { status: 200 }), async () => {
        await withPane(makeConv(22), [qEntry('401', '触控测试问题', 1000)], {}, async (host) => {
          await actClick(host.querySelector<HTMLButtonElement>('.conversation-outline-trigger')!)
          const popover = document.querySelector<HTMLElement>('.conversation-outline-popover')
          const searchInput = popover?.querySelector<HTMLInputElement>('input') ?? null
          assert.ok(popover !== null && searchInput !== null)
          assert.ok(document.activeElement === popover, 'coarse touch should focus popover container')
          assert.ok(document.activeElement !== searchInput, 'coarse touch must not auto-focus search input')
        })
      })
    } finally {
      window.matchMedia = origMatchMedia
    }
  })

  test('ConversationOutlinePopover: Mod+G panel toggle, IME guard, no Enter hijack on loadEarlier/SegmentedControl, Home/End, option focus sync, Esc clears search first, and jump focuses turn container', async () => {
    const entries: ConversationEntry[] = [
      qEntry('501', '第一问：网络排查', 1000),
      aEntry('502', [
        { type: 'thinking', thinking: '内部思考细节' },
        {
          type: 'text',
          text: '# 诊断结论\n\n跳转到 [详细表格](#详细表格)\n\n## 详细表格\n\n| 列A | 列B |\n| --- | --- |\n| 1 | 2 |\n\n```ts\nconst x = 1\n```',
        },
      ]),
      { id: '503', kind: 'pi.compaction', model: [{ role: 'user', content: '精简摘要内容' }] },
      qEntry('504', '第二问：性能分析', 2000),
    ]
    let loadEarlierCalls = 0

    await withPane(
      makeConv(23),
      entries,
      {
        detailExtra: { nextCursor: 'older-cursor' },
        panel: 'primary',
        onStore: (store) => {
          ;(store.actions as unknown as { loadEarlierEntries: (id: number) => Promise<void> }).loadEarlierEntries =
            async () => {
              loadEarlierCalls += 1
            }
        },
      },
      async (host) => {
        assert.equal(host.querySelector<HTMLElement>('.msg-md-table-scroll')?.tabIndex, 0)
        assert.equal(host.querySelector<HTMLElement>('.code-block-pre')?.tabIndex, 0)

        const disclosureBtns = [...host.querySelectorAll<HTMLButtonElement>('button[aria-expanded="false"]')]
        assert.ok(disclosureBtns.length >= 2)
        await act(async () => {
          for (const btn of disclosureBtns) btn.click()
        })
        assert.equal(host.querySelector<HTMLElement>('.thinking-expanded-body')?.tabIndex, 0)
        assert.equal(host.querySelector<HTMLElement>('.context-divider-expanded')?.tabIndex, 0)

        await withScrollSpy(async () => {
          await actClick(host.querySelector<HTMLAnchorElement>('a[href^="#"]')!)
          const targetHeading = host.querySelector<HTMLElement>('h2')
          assert.ok(targetHeading !== null && document.activeElement === targetHeading)

          const fireShortcut = (panel: string) =>
            act(async () => {
              window.dispatchEvent(new CustomEvent('helmx:shortcut', { detail: { action: 'toggle-outline', panel } }))
            })
          await fireShortcut('split')
          assert.ok(document.querySelector('.conversation-outline-popover') === null)
          await fireShortcut('primary')
          const popover = document.querySelector<HTMLElement>('.conversation-outline-popover')!
          assert.ok(popover !== null)

          const searchInput = popover.querySelector<HTMLInputElement>('input')!
          const options = () => outlineItems(popover)
          assert.ok(options().length >= 4)

          await actKey(searchInput, 'Home')
          assert.equal(options()[0]!.getAttribute('aria-selected'), 'true')
          await actKey(searchInput, 'End')
          assert.equal(options().at(-1)!.getAttribute('aria-selected'), 'true')
          await act(async () => {
            options()[1]!.focus()
          })
          assert.equal(options()[1]!.getAttribute('aria-selected'), 'true')

          await act(async () => {
            for (const key of ['Enter', 'Escape']) {
              const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
              Object.defineProperty(ev, 'isComposing', { value: true })
              searchInput.dispatchEvent(ev)
            }
          })
          assert.ok(document.querySelector('.conversation-outline-popover') !== null)

          const loadEarlierBtn = popover.querySelector<HTMLButtonElement>('.conversation-outline-earlier-btn')!
          let earlierEnter!: KeyboardEvent
          await act(async () => {
            loadEarlierBtn.focus()
            earlierEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
            loadEarlierBtn.dispatchEvent(earlierEnter)
          })
          assert.equal(earlierEnter.defaultPrevented, false)
          assert.ok(document.querySelector('.conversation-outline-popover') !== null)
          assert.equal(loadEarlierCalls, 0)

          await actType(searchInput, '诊断')
          assert.equal(searchInput.value, '诊断')
          await act(async () => {
            searchInput.focus()
            searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
          })
          assert.equal(searchInput.value, '')
          assert.ok(document.querySelector('.conversation-outline-popover') !== null)

          await actKey(searchInput, 'Home')
          await actKey(searchInput, 'Enter')
          const turnWrapper = host.querySelector<HTMLElement>('[data-entry-id="501"]')!
          assert.ok(turnWrapper !== null)
          assert.equal(turnWrapper.tabIndex, -1)
          assert.ok(document.activeElement === turnWrapper)

          let outerEscapes = 0
          const onOuterKeyDown = (ev: KeyboardEvent): void => {
            if (ev.key === 'Escape') outerEscapes += 1
          }
          window.addEventListener('keydown', onOuterKeyDown)
          try {
            await actKey(host.querySelector<HTMLButtonElement>('.pane-more-menu button')!, 'Enter')
            const renameItem = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
              (el.textContent ?? '').includes('Rename'),
            )!
            assert.ok(renameItem !== undefined)
            await actClick(renameItem)
            const renameInput = host.querySelector<HTMLInputElement>('.pane-title-rename-input')!
            assert.ok(renameInput !== null)

            await actKey(renameInput, 'Enter', { keyCode: 229 })
            assert.ok(host.querySelector('.pane-title-rename-input') !== null)

            let escEv!: KeyboardEvent
            await act(async () => {
              escEv = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
              renameInput.dispatchEvent(escEv)
            })
            assert.equal(escEv.defaultPrevented, true)
            assert.equal(outerEscapes, 0)
            assert.ok(host.querySelector('.pane-title-rename-input') === null)
          } finally {
            window.removeEventListener('keydown', onOuterKeyDown)
          }
        })
      },
    )
  })
})
