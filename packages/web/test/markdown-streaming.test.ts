/**
 * MarkdownView 流式分块冻结渲染、GitHub Alerts、表格溢出、标题 slug 与空行占位折行测试。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterAll, beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act, useEffect } from 'react'
import type { PluginUiContribution } from '@helmx/protocol'
import { GITHUB_ALERT_KINDS, isGitHubAlertKind } from '@helmx/ui'
import {
  extractAstHeadings, extractTableMarkdownSource, remarkGithubAlerts,
  remarkHeadingIndices, slugifyMarkdownHeading, splitStreamingMarkdownBlocks,
} from '../src/conversation/markdown-model.js'
import { MarkdownView } from '../src/conversation/MarkdownView.js'
import { resetPluginClientCache, seedPluginClientModule } from '../src/lib/plugin-client.js'
import { getBaselineFetch, mountDomRoot } from './helpers/dom-harness.js'
import { stubFetch } from './helpers/fetch-stub.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { makeTestStore } from './helpers/store.js'

Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })
const e = React.createElement
const pluginStats = { mounts: 0, unmounts: 0, renders: 0 }
const resetStats = () => { pluginStats.mounts = pluginStats.unmounts = pluginStats.renders = 0 }

function CountingCodeBlock(props: { language?: string; code?: string }) {
  pluginStats.renders += 1
  useEffect(() => { pluginStats.mounts += 1; return () => { pluginStats.unmounts += 1 } }, [])
  return e('div', { className: 'counting-code', 'data-code': props.code ?? '' }, `${props.language ?? ''}:${(props.code ?? '').length}`)
}
const counterContribs: PluginUiContribution[] = [['cnt'], ['typescript']].map((languages) => ({
  pluginId: 'builtin:test-stream-counter', surface: 'markdown.codeBlock',
  spec: { id: `counter-${languages.join('-')}`, languages, client: { module: 'index.tsx', export: 'CountingCodeBlock' } },
}))

function installSeededEnv(): () => void {
  const realFetch = getBaselineFetch()
  seedPluginClientModule('builtin:test-stream-counter', 'index.tsx', { CountingCodeBlock })
  const restore = stubFetch(async (input, init) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    return u.includes('/client.mjs') ? new Response('', { status: 200, headers: { 'x-helmx-client-hash': 'seeded' } }) : realFetch(input, init)
  })
  return () => { restore(); resetPluginClientCache() }
}

interface ViewProps { text: string; streaming?: boolean; breaks?: boolean; locale?: 'en' | 'zh-CN' }
async function withView<T>(init: ViewProps, fn: (v: { host: HTMLElement; render: (p: Omit<ViewProps, 'locale'>) => Promise<void> }) => Promise<T> | T): Promise<T> {
  const store = makeTestStore({ uiContributions: counterContribs, ...(init.locale ? { locale: init.locale } : {}) })
  const tree = (p: Omit<ViewProps, 'locale'>) => e(HostStoreProviders, { value: store }, e(MarkdownView, p))
  const m = await mountDomRoot(tree(init))
  try { return await fn({ host: m.host, render: (p) => m.rerender(tree(p)) }) } finally { m.unmount() }
}

const longPara = (label: string) => `${label}：${'这是用于超过整篇渲染阈值的流式正文段落'.repeat(12)}`
const richDoc = [
  '# 一级标题', longPara('段落一'), '## 二级标题', '| 列 | 值 |', '| --- | --- |', '| 甲 | 1 |', '| 乙 | 2 |', '',
  '1. 第一项', '', '2. 第二项', '', '- 嵌套列表甲', '  - 嵌套列表乙', '', '> 引用一行', '> 引用两行', '',
  'Setext 标题\n===', '', '#### 四级不编号', longPara('段落二'), '```cnt', 'EQUIV-CODE', '```', '',
  '链接 [外链](https://example.com) 与 [产物](artifact:art-1)。', longPara('段落三'),
].join('\n')
const multiLineLabel = `开头 [foo bar] 引用。\n\n${'普通文本。'.repeat(160)}\n\n[foo\nbar]: https://example.com/ref`
const thresholdInit = '# 流式标题\n\n' + '这是一段固定的浏览器测试文本，用于验证长时间线的屏幕外渲染隔离、滚动和Outline定位。'.repeat(8) + '\n\n```typescript\nconst fixed = 42\n```\n\n## 第二个标题\n\n正在增长'
const thresholdAppend = '，继续输出直到最后一个段落完成。'.repeat(20)
const assertJoin = (text: string, blocks: string[]) => assert.equal(blocks.join(''), text)

describe('markdown-streaming', () => {
  let restoreEnv: (() => void) | undefined
  beforeAll(() => { restoreEnv = installSeededEnv() })
  afterAll(() => { restoreEnv?.() })

  test('splitStreamingMarkdownBlocks、extractAstHeadings 与 remarkHeadingIndices 纯函数契约', () => {
    assert.deepEqual(splitStreamingMarkdownBlocks('a\n\nb'), ['a\n\n', 'b'])
    assert.deepEqual(splitStreamingMarkdownBlocks('短文无空行'), ['短文无空行'])
    assert.deepEqual(splitStreamingMarkdownBlocks('a\n\nb\r\n\nc'), ['a\n\nb\r\n\nc'])
    const doc3 = `${'甲'.repeat(300)}\n\n${'乙'.repeat(300)}\n\n${'丙'.repeat(100)}`
    assert.equal(splitStreamingMarkdownBlocks(doc3).length, 3); assertJoin(doc3, splitStreamingMarkdownBlocks(doc3))
    assert.equal(splitStreamingMarkdownBlocks(`${'甲'.repeat(400)}\n${'乙'.repeat(400)}`).length, 1)

    const tail = `\n\n${'尾'.repeat(600)}`
    for (const line of ['[ref]: https://x', '  [ref]: https://x', '[^1]: 脚注', '> [ref]: https://x', '- [ref]: https://x', '[foo', '[a\\]b]: https://x', '[普通链接](https://example.com) 误伤']) {
      const d = `${'首'.repeat(600)}\n\n${line}${tail}`
      assert.equal(splitStreamingMarkdownBlocks(d).length, 1, line); assertJoin(d, splitStreamingMarkdownBlocks(d))
    }
    const fenceDef = `${'首'.repeat(590)}\n\n\`\`\`\n[ref]: literal\n\`\`\`\n\n${'尾'.repeat(100)}`
    assert.ok(splitStreamingMarkdownBlocks(fenceDef).length >= 3); assertJoin(fenceDef, splitStreamingMarkdownBlocks(fenceDef))

    // 假围栏、围栏失信心、HTML、列表、引用、Setext、表格、围栏闭合、空行开头
    assert.ok(splitStreamingMarkdownBlocks(`${'首'.repeat(590)}\n\n\`\`\`info\`x\n假围栏\n\n${'尾'.repeat(100)}`).length >= 3)
    assert.equal(splitStreamingMarkdownBlocks(`${'首'.repeat(590)}\n\n\`\`\`info\`x\n假围栏\n\n[ref]: https://example.com/z\n\n${'尾'.repeat(100)}`).length, 1)
    assert.equal(splitStreamingMarkdownBlocks(`- 项\n  \`\`\`\ncode\nx 浅缩进\n\`\`\`\n\n[ref]: https://example.com/d\n\n${'尾'.repeat(100)}`).length, 1)
    assert.equal(splitStreamingMarkdownBlocks(`${'首'.repeat(600)}\n\n<div>\n内容\n</div>\n\n${'尾'.repeat(100)}`).length, 1)
    assert.ok(splitStreamingMarkdownBlocks(`${'首'.repeat(600)} 换行后 <br> 标签\n\n${'尾'.repeat(100)}`).length >= 2)
    assert.equal(splitStreamingMarkdownBlocks(`1. 一\n\n2. 二\n\n3. 三\n\n${'尾'.repeat(600)}`).length, 2)
    assert.equal(splitStreamingMarkdownBlocks(`- 甲\n  缩进\n\n- 乙\n\n    代码\n\n${'尾'.repeat(600)}`).length, 2)
    assert.equal(splitStreamingMarkdownBlocks(`${'段'.repeat(60)}\n\n    缩进延续\n\n${'尾'.repeat(600)}`).length, 2)
    assert.equal(splitStreamingMarkdownBlocks(`> 甲\n\n> 乙\n\n${'尾'.repeat(600)}`).length, 3)
    assert.equal(splitStreamingMarkdownBlocks(`> 甲\n延续\n\n${'尾'.repeat(600)}`).length, 2)
    const setextB = splitStreamingMarkdownBlocks(`标题甲\n===\n\n${'尾段'.repeat(300)}\n\n---\n\n${'末段'.repeat(100)}`)
    assert.ok(setextB[0]!.replace(/\n+$/, '') === '标题甲\n===' && setextB.length >= 3)
    const tableB = splitStreamingMarkdownBlocks(`${'首'.repeat(600)}\n\n| 列 | 值 |\n| --- | --- |\n| 甲 | 1 |\n\n${'尾'.repeat(100)}`)
    assert.ok(tableB.length === 3 && tableB[1]!.startsWith('| 列 | 值 |'))
    assert.equal(splitStreamingMarkdownBlocks(`${'首'.repeat(590)}\n\n\`\`\`\`\ncode\n\`\`\`\n假闭合\n\n更多`).length, 2)
    const cross = splitStreamingMarkdownBlocks(`${'首'.repeat(590)}\n\n~~~\ncode\n\`\`\`\ncode2\n~~~\n\n${'尾'.repeat(100)}`)
    assert.ok(cross.length >= 3 && cross[1]!.startsWith('~~~') && cross[1]!.includes('code2'))
    assert.equal(splitStreamingMarkdownBlocks(`${'首'.repeat(590)}\n\n\`\`\`\ncode\n\`\`\`   \n\n${'尾'.repeat(100)}`).length, 3)
    assert.equal(splitStreamingMarkdownBlocks(`${'首'.repeat(590)}\n\n\`\`\`js\ncode\n\ninside\n`).length, 2)
    const leadB = splitStreamingMarkdownBlocks(`\n\n${'正文'.repeat(400)}\n\n${'尾'.repeat(100)}`)
    assert.ok(leadB.length === 2 && leadB[0]!.trimStart().startsWith('正文'))

    // 富文档任意切割点前缀稳定
    const frames = [0.2, 0.35, 0.5, 0.62, 0.75, 0.85, 0.93, 1].map((f) => richDoc.slice(0, Math.max(1, Math.floor(richDoc.length * f))))
    let prev = splitStreamingMarkdownBlocks(frames[0]!)
    for (const f of frames.slice(1)) {
      const next = splitStreamingMarkdownBlocks(f), frozen = prev.length - 1
      for (let j = 0; j < frozen; j += 1) assert.equal(next[j], prev[j])
      assert.ok(next.length >= prev.length && next[frozen]!.startsWith(prev[frozen]!))
      assertJoin(f, next); prev = next
    }
    assert.equal(prev.length, 5)

    for (const [md, n] of [
      ['## 甲\n\n正文\n\n# 乙\n\n#### 丙\n\n##### 丁', 4], ['Setext 一\n===', 1], ['Setext 二\n---', 1],
      ['> 引用\n>\n> ### 三级', 1], ['- 项\n  - ## 嵌套', 1], ['```\n# 代码\n```\n\n## 真', 1], ['    # 缩进\n\n### 真', 1], ['', 0],
    ] as Array<[string, number]>) assert.equal(extractAstHeadings(md).length, n)

    const tree = { type: 'root', children: [{ type: 'heading', depth: 2, children: [] }, { type: 'heading', depth: 4, children: [] }, { type: 'heading', depth: 1, children: [] }, { type: 'paragraph', children: [] }] }
    remarkHeadingIndices({ offset: 5 })(tree)
    assert.deepEqual([0, 1, 2].map((i) => (tree.children[i] as { data?: { hProperties?: Record<string, unknown> } }).data?.hProperties?.['data-heading-index']), [5, 6, 7])
  })

  test('MarkdownView 流式冻结、多行 label、跨 600 阈值、标题索引等价、streaming=false 零重挂载与长 append 性能', async () => {
    resetStats()
    await withView({ text: multiLineLabel }, async (whole) => {
      await withView({ text: multiLineLabel, streaming: true }, (s) => {
        assert.equal(s.host.querySelectorAll('a[href="https://example.com/ref"]').length, 1)
        assert.equal(s.host.innerHTML, whole.host.innerHTML)
      })
      const cleanPrefix = multiLineLabel.slice(0, multiLineLabel.lastIndexOf('\n\n[foo\nbar]: https://example.com/ref'))
      await withView({ text: cleanPrefix, streaming: true }, async (v) => {
        assert.equal(v.host.querySelectorAll('a[href="https://example.com/ref"]').length, 0)
        await v.render({ text: multiLineLabel, streaming: true })
        assert.equal(v.host.innerHTML, whole.host.innerHTML)
      })
    })

    resetStats()
    const finalThreshold = thresholdInit + thresholdAppend
    assert.ok(thresholdInit.length <= 600 && finalThreshold.length > 600)
    await withView({ text: finalThreshold }, async (whole) => {
      await withView({ text: thresholdInit, streaming: true }, async (v) => {
        const node = v.host.querySelector('[data-code="const fixed = 42"]')!
        const { mounts, renders } = pluginStats
        for (let step = 1; step <= 4; step += 1) {
          await v.render({ text: thresholdInit + thresholdAppend.slice(0, Math.floor((thresholdAppend.length * step) / 4)), streaming: true })
          assert.equal(pluginStats.mounts, mounts)
          assert.ok(v.host.querySelector('[data-code="const fixed = 42"]') === node)
        }
        assert.equal(pluginStats.renders, renders)
        assert.equal(v.host.innerHTML, whole.host.innerHTML)
      })
    })

    resetStats()
    const f1 = [longPara('第一段'), '```cnt\nCODE-A\n```', longPara('第二段'), longPara('第三段')].join('\n\n')
    await withView({ text: f1, streaming: true }, async (v) => {
      assert.equal(pluginStats.mounts, 1)
      const r = pluginStats.renders
      await v.render({ text: `${f1}\n\n${longPara('冻结后续段')}`, streaming: true })
      await v.render({ text: `${f1}\n\n${longPara('冻结后续段')}\n\n${longPara('再追加段')}`, streaming: true })
      assert.deepEqual([pluginStats.renders, pluginStats.mounts], [r, 1])
    })

    const headingDoc = ['## 标题甲', longPara('段一'), '### 标题乙', longPara('段二'), 'Setext 大标题\n===', '#### 四级', longPara('段三'), '## 标题戊', longPara('段四')].join('\n\n')
    await withView({ text: headingDoc }, async (whole) => {
      await withView({ text: headingDoc, streaming: true }, (s) => {
        assert.equal(s.host.innerHTML, whole.host.innerHTML)
        assert.deepEqual([...s.host.querySelectorAll('[data-heading-index]')].map((el) => [el.getAttribute('data-heading-index'), el.tagName, el.textContent]),
          [['0', 'H2', '标题甲'], ['1', 'H3', '标题乙'], ['2', 'H1', 'Setext 大标题'], ['3', 'H4', '四级'], ['4', 'H2', '标题戊']])
      })
    })

    resetStats()
    const richFrames = [0.25, 0.45, 0.6, 0.75, 0.9, 1].map((f) => richDoc.slice(0, Math.max(1, Math.floor(richDoc.length * f))))
    await withView({ text: richFrames[0]!, streaming: true }, async (v) => {
      for (const f of richFrames.slice(1)) await v.render({ text: f, streaming: true })
      const { renders, mounts } = pluginStats, html = v.host.innerHTML
      await v.render({ text: richFrames.at(-1)!, streaming: false })
      assert.deepEqual([v.host.innerHTML, pluginStats.renders, pluginStats.mounts], [html, renders, mounts])
      const finalText = `${richFrames.at(-1)!}\n\n${longPara('完成收尾段')}`
      await v.render({ text: finalText, streaming: false })
      assert.equal(pluginStats.mounts, mounts)
      await withView({ text: finalText }, (whole) => {
        assert.equal(v.host.innerHTML, whole.host.innerHTML); assert.equal(pluginStats.mounts, mounts + 1)
      })
    })

    // 后文引用回退 + 公共前缀复用/整体替换 + 24 段长文档性能
    resetStats()
    const refF1 = [`详见 [资料] ${'正文'.repeat(300)}`, '```cnt\nCODE-B\n```', longPara('段二'), longPara('段三')].join('\n\n')
    await withView({ text: refF1, streaming: true }, async (v) => {
      const m1 = pluginStats.mounts
      await v.render({ text: `${refF1}\n\n[资料]: https://example.com/x\n\n${longPara('定义后')}`, streaming: true })
      assert.equal(v.host.querySelector('a[href="https://example.com/x"]')?.textContent, '资料')
      assert.equal(pluginStats.mounts, m1 + 1)
    })

    resetStats()
    const repF1 = [longPara('第一段'), '```cnt\nCODE-C\n```', longPara('第二段'), longPara('第三段')].join('\n\n')
    await withView({ text: repF1, streaming: true }, async (v) => {
      const r1 = pluginStats.renders
      await v.render({ text: [longPara('第一段'), '```cnt\nCODE-C\n```', longPara('全新第三段'), '', longPara('全新第四段')].join('\n\n'), streaming: true })
      assert.deepEqual([pluginStats.mounts, pluginStats.renders], [1, r1])
      await v.render({ text: `${longPara('不同开头')}\n\n\`\`\`cnt\nCODE-D\n\`\`\`\n\n${longPara('不同结尾')}`, streaming: true })
      assert.ok(pluginStats.renders > r1 && v.host.querySelector('[data-code="CODE-D"]') && !v.host.querySelector('[data-code="CODE-C"]'))
    })

    resetStats()
    const parts: string[] = []
    for (let i = 1; i <= 24; i += 1) { parts.push(longPara(`第${i}段`)); if (i === 4 || i === 12 || i === 20) parts.push(`\`\`\`cnt\nCODE-${i}\n\`\`\``) }
    const fullDoc = parts.join('\n\n')
    const after12 = fullDoc.indexOf('\n\n', fullDoc.indexOf('```cnt\nCODE-12') + 10) + 2
    const longFrames = [0.08, 0.16, 0.24, 0.32, 0.44, after12 / fullDoc.length, 0.56, 0.64, 0.72, 0.8, 0.9, 1].sort((a, b) => a - b).map((c) => fullDoc.slice(0, Math.max(1, Math.floor(fullDoc.length * c))))
    await withView({ text: longFrames[0]!, streaming: true }, async (v) => {
      let code12: Element | null = null
      for (const f of longFrames.slice(1)) { await v.render({ text: f, streaming: true }); code12 ??= v.host.querySelector('[data-code="CODE-12"]') }
      assert.ok(code12 !== null && v.host.querySelector('[data-code="CODE-12"]') === code12)
      const rFrozen = pluginStats.renders
      await v.render({ text: fullDoc, streaming: false })
      assert.equal(pluginStats.renders, rFrozen); assert.equal(pluginStats.mounts, 3); assert.ok(pluginStats.renders <= 9)
    })
  })

  test('GitHub Alerts、表格溢出监听、重复标题 Slug 与空行占位 <br /> 折行', async () => {
    assert.deepEqual([...GITHUB_ALERT_KINDS], ['note', 'tip', 'important', 'warning', 'caution'])
    assert.ok(isGitHubAlertKind('note') && isGitHubAlertKind('caution') && !isGitHubAlertKind('unknown') && !isGitHubAlertKind(null) && typeof remarkGithubAlerts === 'function')

    for (const [marker, type, enTitle, zhTitle] of [
      ['NOTE', 'note', 'Note', '说明'], ['tip', 'tip', 'Tip', '提示'], ['Important', 'important', 'Important', '重要'], ['WARNING', 'warning', 'Warning', '警告'], ['cAuTiOn', 'caution', 'Caution', '警示'],
    ] as const) {
      await withView({ text: `> [!${marker}]\n> Body for ${type}`, locale: 'en' }, (v) => {
        const el = v.host.querySelector(`.md-alert.md-alert--${type}[data-alert="${type}"][role="note"]`)!
        assert.ok(el && !v.host.querySelector('blockquote') && el.querySelector('.md-alert-title')?.textContent === enTitle && el.querySelector('.md-alert-body')?.textContent?.trim() === `Body for ${type}`)
      })
      await withView({ text: `> [!${marker}]\n> 中文`, locale: 'zh-CN' }, (v) => assert.equal(v.host.querySelector(`.md-alert--${type} .md-alert-title`)?.textContent, zhTitle))
    }

    await withView({ text: '> [!WARNING]\n>\n> First\n>\n> Second' }, (v) => assert.deepEqual([...v.host.querySelectorAll('.md-alert--warning .md-alert-body p')].map((p) => p.textContent), ['First', 'Second']))
    await withView({ text: '> [!NOTE]\n> L1\n> L2', breaks: true }, (v) => { const p = v.host.querySelector('.md-alert--note .md-alert-body p')!; assert.ok(p.firstChild?.nodeName === '#text' && p.querySelectorAll('br').length === 1) })
    await withView({ text: '> [!NOTE]\n> *italic* next', breaks: true }, (v) => assert.equal(v.host.querySelector('.md-alert--note .md-alert-body em')?.textContent, 'italic'))
    await withView({ text: '> [!TIP]  \n> *hard* break' }, (v) => assert.ok(v.host.querySelector('.md-alert--tip .md-alert-body em')?.textContent === 'hard' && v.host.querySelectorAll('.md-alert--tip .md-alert-body br').length === 0))
    await withView({ text: '> [!TIP]' }, (v) => assert.equal(v.host.querySelector('.md-alert--tip .md-alert-body')?.innerHTML, ''))
    for (const md of ['> [!NOTE] inline', '> [!NOTE] *em*', '> [!NOTE] `code`', '> [!UNKNOWN]\n> Body', '> Regular\n> line']) {
      await withView({ text: md }, (v) => assert.ok(!v.host.querySelector('.md-alert') && v.host.querySelector('blockquote')))
    }

    assert.equal(splitStreamingMarkdownBlocks(`${longPara('前')}\n\n> [!NOTE]: https://example.com\n\n${longPara('尾')}`).length, 1)
    assert.equal(splitStreamingMarkdownBlocks(`${longPara('前')}\n\n[!NOTE]\n\n${longPara('尾')}`).length, 1)
    resetStats()
    const alertPre = `${longPara('前置')}\n\n\`\`\`cnt\nALERT-CODE\n\`\`\`\n\n> [!IMPORTANT]\n> Critical`
    await withView({ text: alertPre, streaming: true }, async (v) => {
      const r = pluginStats.renders, full = `${alertPre}\n\n${longPara('追加')}`
      await v.render({ text: full, streaming: true })
      assert.deepEqual([pluginStats.mounts, pluginStats.renders], [1, r])
      assert.ok(v.host.querySelector('.md-alert--important[data-alert="important"]'))
      await v.render({ text: full, streaming: false })
      await withView({ text: full }, (whole) => assert.equal(v.host.innerHTML, whole.host.innerHTML))
    })

    const origRO = globalThis.ResizeObserver, obs: Element[] = [], cbs: Array<() => void> = []
    globalThis.ResizeObserver = class { constructor(cb: ResizeObserverCallback) { cbs.push(() => cb([], this as unknown as ResizeObserver)) } observe(t: Element) { obs.push(t) } unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver
    try {
      const initMd = '| 列A | 列B |\n| --- | --- |\n| 1 | 2 |'
      await withView({ text: initMd, streaming: true }, async (v) => {
        const wrap = v.host.querySelector<HTMLElement>('.msg-md-table-wrap')!, sc = v.host.querySelector<HTMLElement>('.msg-md-table-scroll')!, tbl = v.host.querySelector<HTMLElement>('.msg-md-table-scroll > table')!
        assert.ok(obs.includes(sc) && obs.includes(tbl))
        let clientWidth = 320, scrollWidth = 320, scrollLeft = 0
        Object.defineProperties(sc, { clientWidth: { configurable: true, get: () => clientWidth }, scrollWidth: { configurable: true, get: () => scrollWidth }, scrollLeft: { configurable: true, get: () => scrollLeft } })
        const ov = () => [wrap.getAttribute('data-overflow-left'), wrap.getAttribute('data-overflow-right')]
        act(() => cbs.forEach((cb) => cb())); assert.deepEqual(ov(), [null, null])
        scrollWidth = 560; await v.render({ text: `${initMd}\n| 很长的单元格撑宽表格 | packages/web/src/conversation/MarkdownView.tsx |`, streaming: true }); assert.deepEqual(ov(), [null, 'true'])
        scrollLeft = 100; act(() => sc.dispatchEvent(new Event('scroll'))); assert.deepEqual(ov(), ['true', 'true'])
        scrollLeft = 240; act(() => sc.dispatchEvent(new Event('scroll'))); assert.deepEqual(ov(), ['true', null])
        scrollLeft = 0; scrollWidth = 320; act(() => cbs.forEach((cb) => cb())); assert.deepEqual(ov(), [null, null])
      })
    } finally { globalThis.ResizeObserver = origRO }

    assert.deepEqual([slugifyMarkdownHeading('1. 架构设计 (Core)'), slugifyMarkdownHeading('   ')], ['1-架构设计-core', ''])
    resetStats()
    const slugPre = ['## Summary', longPara('一'), '```cnt\nSLUG-CODE\n```', '### 架构设计'].join('\n\n')
    await withView({ text: slugPre, streaming: true }, async (v) => {
      const r = pluginStats.renders, full = [slugPre, '## Summary', '#### Summary 1', '## Summary', '### 架构设计', longPara('尾')].join('\n\n')
      await v.render({ text: full, streaming: true }); assert.deepEqual([pluginStats.mounts, pluginStats.renders], [1, r])
      await v.render({ text: full, streaming: false })
      await withView({ text: full }, (whole) => {
        assert.equal(v.host.innerHTML, whole.host.innerHTML)
        assert.deepEqual([...v.host.querySelectorAll('h1,h2,h3,h4,h5,h6')].map((el) => el.id), ['summary', '架构设计', 'summary-1', 'summary-1-1', 'summary-2', '架构设计-1'])
      })
    })

    assert.equal(splitStreamingMarkdownBlocks('para 1\n\n<br />\n\npara 2').length, 3)
    // 表格「复制源码」：按 hast 偏移从所属源文本切片；引用块续行的 `> ` 剥离；偏移缺失或越界则不提供复制。
    const quotedTable = '> | a | b |\n> | --- | --- |\n> | 1 | 2 |\n'
    const qStart = quotedTable.indexOf('| a |'), qEnd = quotedTable.indexOf('| 1 | 2 |') + '| 1 | 2 |'.length
    assert.equal(extractTableMarkdownSource(quotedTable, { start: { line: 1, column: 4, offset: qStart }, end: { line: 3, column: 14, offset: qEnd } }), '| a | b |\n| --- | --- |\n| 1 | 2 |')
    assert.equal(extractTableMarkdownSource('| a |\n| - |', { start: { line: 1, column: 1, offset: 0 }, end: { line: 2, column: 6 } }), null)
    assert.equal(extractTableMarkdownSource('| a |\n| - |', { start: { line: 1, column: 1, offset: 0 }, end: { line: 2, column: 6, offset: 99 } }), null)
    assert.equal(extractTableMarkdownSource('| a |\n| - |', undefined), null)
    const brMd = ['* first', '* <br />', '* last', '', '1. one', '2. <br />', '', '- [ ] done', '- [ ] <br />', '', 'para 1', '', '<br />', '', 'para 2', '', '> <br />', '', '| <br /> | line 1<br>line 2 |', '| --- | --- |', '| a | b |', '', '为什么空序列 * 阅读模式显示 <br />?'].join('\n')
    await withView({ text: brMd }, ({ host }) => {
      assert.equal(host.querySelectorAll('ul:not(.contains-task-list) > li')[1]!.textContent?.trim(), '')
      assert.equal(host.querySelectorAll('ol > li')[1]!.textContent?.trim(), '')
      const t1 = host.querySelectorAll('ul.contains-task-list > li')[1]!
      assert.ok(t1.querySelector('input[type="checkbox"]') && !t1.textContent?.includes('<br'))
      const bq = host.querySelector('blockquote')!
      assert.ok(!bq.textContent?.includes('<br') && bq.querySelector('br'))
      const ths = [...host.querySelectorAll('thead th')]
      assert.ok(ths[0]!.textContent?.trim() === '' && ths[1]!.querySelector('br') && !ths[1]!.textContent?.includes('<br'))
      const lp = [...host.querySelectorAll('p')].at(-1)!
      assert.ok(lp.textContent === '为什么空序列 * 阅读模式显示 <br />?' && lp.querySelectorAll('br').length === 0)
    })
  })
})
