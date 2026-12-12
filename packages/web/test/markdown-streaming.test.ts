/**
 * MarkdownView 流式分块冻结渲染、GitHub Alerts、表格溢出、标题 slug 与空行占位折行测试。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterAll, beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act, useEffect } from 'react'
import type { PluginUiContribution } from '@helmx/protocol'
import {
  GITHUB_ALERT_TYPES,
  countHeadingsUpToH3,
  isGithubAlertType,
  remarkGithubAlerts,
  remarkHeadingIndices,
  slugifyMarkdownHeading,
  splitStreamingMarkdownBlocks,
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
const resetPluginStats = (): void => {
  pluginStats.mounts = pluginStats.unmounts = pluginStats.renders = 0
}

function CountingCodeBlock(props: { language?: string; code?: string }): React.ReactNode {
  pluginStats.renders += 1
  useEffect(() => {
    pluginStats.mounts += 1
    return () => {
      pluginStats.unmounts += 1
    }
  }, [])
  return e('div', { className: 'counting-code', 'data-code': props.code ?? '' }, `${props.language ?? ''}:${(props.code ?? '').length}`)
}

const counterContribution = (languages: string[]): PluginUiContribution => ({
  pluginId: 'builtin:test-stream-counter',
  surface: 'markdown.codeBlock',
  spec: { id: `counter-${languages.join('-')}`, languages, client: { module: 'index.tsx', export: 'CountingCodeBlock' } },
})
const counterContributions: PluginUiContribution[] = [counterContribution(['cnt']), counterContribution(['typescript'])]

function installSeededClientEnv(): () => void {
  const realFetch = getBaselineFetch()
  seedPluginClientModule('builtin:test-stream-counter', 'index.tsx', { CountingCodeBlock })
  const restore = stubFetch(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    return url.includes('/client.mjs')
      ? new Response('', { status: 200, headers: { 'x-helmx-client-hash': 'seeded' } })
      : realFetch(input, init)
  })
  return () => {
    restore()
    resetPluginClientCache()
  }
}

interface MountedViewProps {
  text: string
  streaming?: boolean
  breaks?: boolean
}

async function mountView(initial: MountedViewProps & { locale?: 'en' | 'zh-CN' }) {
  const store = makeTestStore({
    uiContributions: counterContributions,
    ...(initial.locale ? { locale: initial.locale } : {}),
  })
  const tree = (props: MountedViewProps) => e(HostStoreProviders, { value: store }, e(MarkdownView, props))
  const m = await mountDomRoot(tree(initial))
  return { host: m.host, render: (props: MountedViewProps) => m.rerender(tree(props)), unmount: m.unmount }
}

const longPara = (label: string): string => `${label}：${'这是用于超过整篇渲染阈值的流式正文段落'.repeat(12)}`
const richDoc = [
  '# 一级标题',
  longPara('段落一'),
  '## 二级标题',
  '| 列 | 值 |',
  '| --- | --- |',
  '| 甲 | 1 |',
  '| 乙 | 2 |',
  '',
  '1. 第一项',
  '',
  '2. 第二项',
  '',
  '- 嵌套列表甲',
  '  - 嵌套列表乙',
  '',
  '> 引用一行',
  '> 引用两行',
  '',
  'Setext 标题\n===',
  '',
  '#### 四级不编号',
  longPara('段落二'),
  '```cnt',
  'EQUIV-CODE',
  '```',
  '',
  '链接 [外链](https://example.com) 与 [产物](artifact:art-1)。',
  longPara('段落三'),
].join('\n')

const multiLineLabelFixture = `开头 [foo bar] 引用。\n\n${'普通文本。'.repeat(160)}\n\n[foo\nbar]: https://example.com/ref`
const thresholdFixtureInitial =
  '# 流式标题\n\n' +
  '这是一段固定的浏览器测试文本，用于验证长时间线的屏幕外渲染隔离、滚动和Outline定位。'.repeat(8) +
  '\n\n```typescript\nconst fixed = 42\n```\n\n## 第二个标题\n\n正在增长'
const thresholdFixtureAppend = '，继续输出直到最后一个段落完成。'.repeat(20)

const assertJoinRoundtrip = (text: string, blocks: string[]): void => assert.equal(blocks.join(''), text)
function assertAppendStable(before: string[], after: string[], label: string): void {
  const frozen = before.length - 1
  for (let i = 0; i < frozen; i += 1) assert.equal(after[i], before[i], `${label}: 前缀块 ${i}`)
  assert.ok(after.length >= before.length && after[frozen]!.startsWith(before[frozen]!), `${label}: 末块原地增长`)
}

describe('splitStreamingMarkdownBlocks 纯函数', () => {
  test('短文同样从首帧分块（无长度阈值）；含 CR 整篇', () => {
    assert.deepEqual(splitStreamingMarkdownBlocks('a\n\nb'), ['a\n\n', 'b'])
    assertJoinRoundtrip('a\n\nb', splitStreamingMarkdownBlocks('a\n\nb'))
    assert.deepEqual(splitStreamingMarkdownBlocks('短文无空行'), ['短文无空行'])
    const withCr = 'a\n\nb\r\n\nc'
    assert.deepEqual(splitStreamingMarkdownBlocks(withCr), [withCr])
  })

  test('段落空行切分且 join 恒等原文；无空行长文保持单块', () => {
    const doc = `${'甲'.repeat(300)}\n\n${'乙'.repeat(300)}\n\n${'丙'.repeat(100)}`
    const blocks = splitStreamingMarkdownBlocks(doc)
    assert.equal(blocks.length, 3)
    assertJoinRoundtrip(doc, blocks)
    const noBlank = `${'甲'.repeat(400)}\n${'乙'.repeat(400)}`
    assert.deepEqual(splitStreamingMarkdownBlocks(noBlank), [noBlank])
  })

  test('容器前缀剥离后行首 [ 即整篇：单行/多行/转义 label 定义、容器内嵌套、行内链接误伤', () => {
    const tail = `\n\n${'尾'.repeat(600)}`
    for (const line of [
      '[ref]: https://x',
      '  [ref]: https://x',
      '[^1]: 脚注',
      '> [ref]: https://x',
      '- [ref]: https://x',
      '[foo',
      '[a\\]b]: https://x',
      '[普通链接](https://example.com) 行首误伤（保守可接受）',
    ]) {
      const doc = `${'首'.repeat(600)}\n\n${line}${tail}`
      const blocks = splitStreamingMarkdownBlocks(doc)
      assert.equal(blocks.length, 1, line)
      assertJoinRoundtrip(doc, blocks)
    }
    const fenceDoc = `${'首'.repeat(590)}\n\n\`\`\`\n[ref]: literal\n\`\`\`\n\n${'尾'.repeat(100)}`
    const fenceBlocks = splitStreamingMarkdownBlocks(fenceDoc)
    assert.ok(fenceBlocks.length >= 3)
    assertJoinRoundtrip(fenceDoc, fenceBlocks)
  })

  test('假围栏（info 含反引号）按段落处理：不吞后续行，定义 gate 照常生效', () => {
    const clean = `${'首'.repeat(590)}\n\n\`\`\`info\`x\n假围栏段落\n\n${'尾'.repeat(100)}`
    const cleanBlocks = splitStreamingMarkdownBlocks(clean)
    assert.ok(cleanBlocks.length >= 3)
    assertJoinRoundtrip(clean, cleanBlocks)
    const withDef = `${'首'.repeat(590)}\n\n\`\`\`info\`x\n假围栏段落\n\n[ref]: https://example.com/z\n\n${'尾'.repeat(100)}`
    assert.equal(splitStreamingMarkdownBlocks(withDef).length, 1)
  })

  test('围栏跟踪失信心（内容列左侧非空白）整篇回退而非保留前缀', () => {
    const doc = `- 项\n  \`\`\`\ncode\nx 浅缩进内容\n\`\`\`\n\n[ref]: https://example.com/d\n\n${'尾'.repeat(100)}`
    assert.equal(splitStreamingMarkdownBlocks(doc).length, 1)
  })

  test('raw HTML 块起始行触发整篇回退；行内 HTML 不受影响', () => {
    assert.equal(splitStreamingMarkdownBlocks(`${'首'.repeat(600)}\n\n<div>\n内容\n</div>\n\n${'尾'.repeat(100)}`).length, 1)
    assert.ok(splitStreamingMarkdownBlocks(`${'首'.repeat(600)} 换行后 <br> 标签\n\n${'尾'.repeat(100)}`).length >= 2)
  })

  test('有序/无序列表跨空行保持单块；缩进延续行不切分', () => {
    const ordered = `1. 第一项\n\n2. 第二项\n\n3. 第三项\n\n${'尾'.repeat(600)}`
    const orderedBlocks = splitStreamingMarkdownBlocks(ordered)
    assert.equal(orderedBlocks.length, 2)
    assert.match(orderedBlocks[0]!, /^1\. 第一项/)
    assertJoinRoundtrip(ordered, orderedBlocks)

    const bullet = `- 项甲\n  缩进延续\n\n- 项乙\n\n    项乙代码延续\n\n${'尾'.repeat(600)}`
    const bulletBlocks = splitStreamingMarkdownBlocks(bullet)
    assert.equal(bulletBlocks.length, 2)
    assertJoinRoundtrip(bullet, bulletBlocks)

    assert.equal(splitStreamingMarkdownBlocks(`${'段落'.repeat(60)}\n\n    缩进代码延续不切分\n\n${'尾'.repeat(600)}`).length, 2)
  })

  test('blockquote 被空行真实终结为两块；lazy 连续行无空行不产生边界', () => {
    const quoted = `> 引用甲\n\n> 引用乙\n\n${'尾'.repeat(600)}`
    const blocks = splitStreamingMarkdownBlocks(quoted)
    assert.equal(blocks.length, 3)
    assert.match(blocks[0]!, /^> 引用甲/)
    assert.match(blocks[1]!, /^> 引用乙/)
    assertJoinRoundtrip(quoted, blocks)
    assert.equal(splitStreamingMarkdownBlocks(`> 引用甲\n延续行\n\n${'尾'.repeat(600)}`).length, 2)
  })

  test('setext 下划线与标题行保持同块；空行后的 ===/--- 是独立段落/分隔线', () => {
    const doc = `标题甲\n===\n\n${'尾段'.repeat(300)}\n\n---\n\n${'末段'.repeat(100)}`
    const blocks = splitStreamingMarkdownBlocks(doc)
    assert.equal(blocks[0]!.replace(/\n+$/, ''), '标题甲\n===')
    assert.ok(blocks.length >= 3)
    assertJoinRoundtrip(doc, blocks)
  })

  test('GFM 表格整体单块，表格前后正常切分', () => {
    const doc = `${'首'.repeat(600)}\n\n| 列 | 值 |\n| --- | --- |\n| 甲 | 1 |\n| 乙 | 2 |\n\n${'尾'.repeat(100)}`
    const blocks = splitStreamingMarkdownBlocks(doc)
    assert.equal(blocks.length, 3)
    assert.match(blocks[1]!, /^\| 列 \| 值 \|/)
    assertJoinRoundtrip(doc, blocks)
  })

  test('围栏：闭栏字符一致且长度足够才闭合；未闭合归并为尾块', () => {
    const shortClose = `${'首'.repeat(590)}\n\n\`\`\`\`\ncode\n\`\`\`\n假闭合后的内容\n\n更多行`
    assert.equal(splitStreamingMarkdownBlocks(shortClose).length, 2)
    assertJoinRoundtrip(shortClose, splitStreamingMarkdownBlocks(shortClose))

    const cross = `${'首'.repeat(590)}\n\n~~~\ncode\n\`\`\`\ncode2\n~~~\n\n${'尾'.repeat(100)}`
    const crossBlocks = splitStreamingMarkdownBlocks(cross)
    assert.ok(crossBlocks.length >= 3 && crossBlocks[1]!.startsWith('~~~') && crossBlocks[1]!.includes('code2'))
    assertJoinRoundtrip(cross, crossBlocks)

    assert.equal(splitStreamingMarkdownBlocks(`${'首'.repeat(590)}\n\n\`\`\`\ncode\n\`\`\`   \n\n${'尾'.repeat(100)}`).length, 3)

    const unclosed = `${'首'.repeat(590)}\n\n\`\`\`js\ncode line\n\nstill inside\n`
    assert.equal(splitStreamingMarkdownBlocks(unclosed).length, 2)
    assertJoinRoundtrip(unclosed, splitStreamingMarkdownBlocks(unclosed))
  })

  test('富文档 append 帧任意切割点下前缀块逐字稳定（含切在围栏/段落中间，无长度阈值相变）', () => {
    const frames = [
      0.2,
      0.35,
      0.5,
      0.62,
      0.75,
      0.85,
      0.93,
      1,
    ].map((f) => richDoc.slice(0, Math.max(1, Math.floor(richDoc.length * f))))
    let prev = splitStreamingMarkdownBlocks(frames[0]!)
    for (let i = 1; i < frames.length; i += 1) {
      const next = splitStreamingMarkdownBlocks(frames[i]!)
      assertAppendStable(prev, next, `帧 ${i}`)
      assertJoinRoundtrip(frames[i]!, next)
      prev = next
    }
    assert.equal(prev.length, 5)
    for (const frame of frames) assertJoinRoundtrip(frame, splitStreamingMarkdownBlocks(frame))
  })

  test('文档以空行开头：空白并入首块，join 恒等且无空白首块', () => {
    const doc = `\n\n${'正文'.repeat(400)}\n\n${'尾'.repeat(100)}`
    const blocks = splitStreamingMarkdownBlocks(doc)
    assert.equal(blocks.length, 2)
    assert.ok(blocks[0]!.trimStart().startsWith('正文'))
    assertJoinRoundtrip(doc, blocks)
  })
})

describe('countHeadingsUpToH3 与 remarkHeadingIndices', () => {
  test('countHeadingsUpToH3：ATX/setext/容器嵌套均计数，H4+ 与代码块内不计数', () => {
    assert.equal(countHeadingsUpToH3('## 甲\n\n正文\n\n# 乙\n\n#### 丙\n\n##### 丁'), 2)
    assert.equal(countHeadingsUpToH3('Setext 一级\n==='), 1)
    assert.equal(countHeadingsUpToH3('Setext 二级\n---'), 1)
    assert.equal(countHeadingsUpToH3('> 引用中的标题\n>\n> ### 引用内三级'), 1)
    assert.equal(countHeadingsUpToH3('- 列表项\n  - ## 嵌套列表内标题'), 1)
    assert.equal(countHeadingsUpToH3('```\n# 代码内井号不是标题\n```\n\n## 真标题'), 1)
    assert.equal(countHeadingsUpToH3('    # 缩进代码内不计数\n\n### 真标题'), 1)
    assert.equal(countHeadingsUpToH3(''), 0)
  })

  test('remarkHeadingIndices：索引从 offset 起连续编号 H1~H3，H4+ 跳过', () => {
    const tree = {
      type: 'root',
      children: [
        { type: 'heading', depth: 2, children: [] },
        { type: 'heading', depth: 4, children: [] },
        { type: 'heading', depth: 1, children: [] },
        { type: 'paragraph', children: [] },
      ],
    }
    remarkHeadingIndices({ offset: 5 })(tree)
    assert.equal(
      (tree.children[0] as { data?: {
        hProperties?: Record<string,
        unknown>,
      } }).data?.hProperties?.['data-heading-index'],
      5,
    )
    assert.equal((tree.children[1] as { data?: { hProperties?: Record<string, unknown> } }).data, undefined)
    assert.equal(
      (tree.children[2] as { data?: {
        hProperties?: Record<string,
        unknown>,
      } }).data?.hProperties?.['data-heading-index'],
      6,
    )
  })
})

describe('MarkdownView 真实浏览器复现 fixture', () => {
  let restoreClientEnv: (() => void) | undefined
  beforeAll(() => { restoreClientEnv = installSeededClientEnv() })
  afterAll(() => { restoreClientEnv?.() })

  test('多行 label 引用定义：streaming 与整篇 DOM 逐字节等价，链接正确解析', async () => {
    resetPluginStats()
    const streamView = await mountView({ text: multiLineLabelFixture, streaming: true })
    const wholeView = await mountView({ text: multiLineLabelFixture })
    try {
      assert.equal(streamView.host.querySelectorAll('a[href="https://example.com/ref"]').length, 1)
      assert.equal(streamView.host.innerHTML, wholeView.host.innerHTML)
    } finally {
      streamView.unmount()
      wholeView.unmount()
    }
  })

  test('多行 label 定义后置到达：冻结前缀诚实重建，最终 DOM 等价整篇', async () => {
    resetPluginStats()
    const cleanPrefix = multiLineLabelFixture.slice(
      0,
      multiLineLabelFixture.lastIndexOf('\n\n[foo\nbar]: https://example.com/ref'),
    )
    const view = await mountView({ text: cleanPrefix, streaming: true })
    const wholeView = await mountView({ text: multiLineLabelFixture })
    try {
      assert.equal(view.host.querySelectorAll('a[href="https://example.com/ref"]').length, 0)
      await view.render({ text: multiLineLabelFixture, streaming: true })
      assert.equal(view.host.querySelectorAll('a[href="https://example.com/ref"]').length, 1)
      assert.equal(view.host.innerHTML, wholeView.host.innerHTML)
    } finally {
      view.unmount()
      wholeView.unmount()
    }
  })

  test('短文跨 600 阈值增长：代码块 DOM 身份与挂载计数跨阈值保持', async () => {
    resetPluginStats()
    assert.ok(thresholdFixtureInitial.length <= 600 &&
      thresholdFixtureInitial.length + thresholdFixtureAppend.length > 600)
    const view = await mountView({ text: thresholdFixtureInitial, streaming: true })
    const finalText = thresholdFixtureInitial + thresholdFixtureAppend
    const wholeView = await mountView({ text: finalText })
    try {
      const codeNode = view.host.querySelector('[data-code="const fixed = 42"]')!
      assert.ok(codeNode !== null)
      const mountsAfterInit = pluginStats.mounts
      const rendersBeforeAppend = pluginStats.renders

      for (let step = 1; step <= 4; step += 1) {
        await view.render({
          text: thresholdFixtureInitial + thresholdFixtureAppend.slice(
            0,
            Math.floor((thresholdFixtureAppend.length * step) / 4),
          ),
          streaming: true,
        })
        assert.equal(pluginStats.mounts, mountsAfterInit)
        assert.ok(view.host.querySelector('[data-code="const fixed = 42"]') === codeNode)
      }
      assert.equal(pluginStats.renders, rendersBeforeAppend)
      assert.equal(view.host.innerHTML, wholeView.host.innerHTML)
    } finally {
      view.unmount()
      wholeView.unmount()
    }
  })
})

describe('MarkdownView 流式分块渲染', () => {
  let restoreClientEnv: (() => void) | undefined
  beforeAll(() => { restoreClientEnv = installSeededClientEnv() })
  afterAll(() => { restoreClientEnv?.() })

  test('append 时已完成代码块不重复解析、不卸载（插件组件渲染/挂载计数）', async () => {
    resetPluginStats()
    const paraTail = longPara('冻结后续段')
    const f1 = [longPara('第一段'), '```cnt\nCODE-A\n```', longPara('第二段'), longPara('第三段')].join('\n\n')
    const view = await mountView({ text: f1, streaming: true })
    try {
      assert.equal(pluginStats.mounts, 1)
      const rendersAfterF1 = pluginStats.renders
      await view.render({ text: `${f1}\n\n${paraTail}`, streaming: true })
      assert.equal(pluginStats.renders, rendersAfterF1)
      assert.equal(pluginStats.mounts, 1)
      assert.ok(view.host.textContent!.includes('冻结后续段'))
      await view.render({ text: `${f1}\n\n${paraTail}\n\n${longPara('再追加段')}`, streaming: true })
      assert.equal(pluginStats.renders, rendersAfterF1)
      assert.equal(pluginStats.mounts, 1)
    } finally {
      view.unmount()
    }
  })

  test('标题偏移跨块连续：与整篇渲染的 data-heading-index 完全一致', async () => {
    resetPluginStats()
    const doc = [
      '## 标题甲',
      longPara('段落一'),
      '### 标题乙',
      longPara('段落二'),
      'Setext 大标题\n===',
      '#### 四级不编号',
      longPara('段落三'),
      '## 标题戊',
      longPara('段落四'),
    ].join('\n\n')
    const splitView = await mountView({ text: doc, streaming: true })
    const wholeView = await mountView({ text: doc })
    try {
      assert.equal(splitView.host.innerHTML, wholeView.host.innerHTML)
      assert.equal(splitView.host.querySelector('[data-heading-index="0"]')?.tagName, 'H2')
      assert.equal(splitView.host.querySelector('[data-heading-index="0"]')?.textContent, '标题甲')
      assert.equal(splitView.host.querySelector('[data-heading-index="1"]')?.tagName, 'H3')
      assert.equal(splitView.host.querySelector('[data-heading-index="2"]')?.tagName, 'H1')
      assert.equal(splitView.host.querySelector('[data-heading-index="2"]')?.textContent, 'Setext 大标题')
      assert.equal(splitView.host.querySelector('[data-heading-index="3"]')?.tagName, 'H2')
      assert.equal(splitView.host.querySelector('[data-heading-index="3"]')?.textContent, '标题戊')
      assert.equal(splitView.host.querySelectorAll('[data-heading-index]').length, 4)
    } finally {
      splitView.unmount()
      wholeView.unmount()
    }
  })

  test('完成切换 streaming=false：零重挂载、零重解析，最终 DOM 等价整篇', async () => {
    resetPluginStats()
    const frames = [0.25, 0.45, 0.6, 0.75, 0.9, 1].map((f) => richDoc.slice(
      0,
      Math.max(1, Math.floor(richDoc.length * f)),
    ))
    const view = await mountView({ text: frames[0]!, streaming: true })
    try {
      for (const frame of frames.slice(1)) await view.render({ text: frame, streaming: true })
      const htmlAfterStream = view.host.innerHTML
      const rendersAfterStream = pluginStats.renders
      const mountsAfterStream = pluginStats.mounts

      await view.render({ text: frames.at(-1)!, streaming: false })
      assert.equal(view.host.innerHTML, htmlAfterStream)
      assert.equal(pluginStats.renders, rendersAfterStream)
      assert.equal(pluginStats.mounts, mountsAfterStream)

      const finalText = `${frames.at(-1)!}\n\n${longPara('完成收尾段')}`
      await view.render({ text: finalText, streaming: false })
      assert.equal(pluginStats.mounts, mountsAfterStream)
      assert.ok(view.host.textContent!.includes('完成收尾段'))

      const wholeView = await mountView({ text: finalText })
      try {
        assert.equal(view.host.innerHTML, wholeView.host.innerHTML)
        assert.equal(pluginStats.mounts, mountsAfterStream + 1)
      } finally {
        wholeView.unmount()
      }
    } finally {
      view.unmount()
    }
  })

  test('后文引用定义改变前文链接：诚实回退整篇并正确渲染链接', async () => {
    resetPluginStats()
    const f1 = [`第一段开头 详见 [资料] 说明 ${'正文'.repeat(300)}`, '```cnt\nCODE-B\n```', longPara('第二段'), longPara('第三段')].join('\n\n')
    const view = await mountView({ text: f1, streaming: true })
    try {
      assert.ok(view.host.textContent!.includes('[资料]') &&
        view.host.querySelector('a[href="https://example.com/x"]') === null)
      const mountsAfterF1 = pluginStats.mounts
      await view.render({ text: `${f1}\n\n[资料]: https://example.com/x\n\n${longPara('定义后段落')}`, streaming: true })
      const link = view.host.querySelector('a[href="https://example.com/x"]')!
      assert.ok(link !== null && link.textContent === '资料')
      assert.equal(pluginStats.mounts, mountsAfterF1 + 1)
    } finally {
      view.unmount()
    }
  })

  test('正文整体替换：缓存重建诚实生效；保留公共前缀时公共块身份保持', async () => {
    resetPluginStats()
    const f1 = [longPara('第一段'), '```cnt\nCODE-C\n```', longPara('第二段'), longPara('第三段')].join('\n\n')
    const view = await mountView({ text: f1, streaming: true })
    try {
      assert.equal(pluginStats.mounts, 1)
      const rendersAfterF1 = pluginStats.renders

      await view.render({
        text: [longPara('第一段'), '```cnt\nCODE-C\n```', longPara('全新第三段'), '', longPara('全新第四段')].join('\n\n'),
        streaming: true,
      })
      assert.equal(pluginStats.mounts, 1)
      assert.equal(pluginStats.renders, rendersAfterF1)
      assert.ok(view.host.textContent!.includes('全新第三段') && !view.host.textContent!.includes('第二段：'))

      await view.render({
        text: `${longPara('完全不同开头的正文')}\n\n\`\`\`cnt\nCODE-D\n\`\`\`\n\n${longPara('完全不同结尾')}`,
        streaming: true,
      })
      assert.ok(pluginStats.renders > rendersAfterF1)
      assert.ok(view.host.querySelector('[data-code="CODE-D"]') !== null &&
        view.host.querySelector('[data-code="CODE-C"]') === null)
    } finally {
      view.unmount()
    }
  })

  test('长 append 样例：冻结后 DOM 节点身份与插件渲染计数保持（性能证据）', async () => {
    resetPluginStats()
    const parts: string[] = []
    for (let i = 1; i <= 24; i += 1) {
      parts.push(longPara(`第${i}段`))
      if (i === 4 || i === 12 || i === 20) parts.push(`\`\`\`cnt\nCODE-${i}\n\`\`\``)
    }
    const fullDoc = parts.join('\n\n')
    const afterFence12 = fullDoc.indexOf('\n\n', fullDoc.indexOf('```cnt\nCODE-12') + 10) + 2
    const cuts = [
      0.08,
      0.16,
      0.24,
      0.32,
      0.44,
      afterFence12 / fullDoc.length,
      0.56,
      0.64,
      0.72,
      0.8,
      0.9,
      1,
    ].sort((a, b) => a - b)
    const frames = cuts.map((c) => fullDoc.slice(0, Math.max(1, Math.floor(fullDoc.length * c))))

    const view = await mountView({ text: frames[0]!, streaming: true })
    try {
      let code12Node: Element | null = null
      for (const frame of frames.slice(1)) {
        await view.render({ text: frame, streaming: true })
        const node = view.host.querySelector('[data-code="CODE-12"]')
        if (node !== null && code12Node === null) code12Node = node
      }
      assert.ok(code12Node !== null && view.host.querySelector('[data-code="CODE-12"]') === code12Node)
      const rendersWhenFrozen = pluginStats.renders
      await view.render({ text: fullDoc, streaming: false })
      assert.equal(pluginStats.renders, rendersWhenFrozen)
      assert.equal(pluginStats.mounts, 3)
      assert.ok(pluginStats.renders <= 9)
    } finally {
      view.unmount()
    }
  })
})

describe('MarkdownView GitHub Alerts 与流式分块兼容', () => {
  let restoreClientEnv: (() => void) | undefined
  beforeAll(() => { restoreClientEnv = installSeededClientEnv() })
  afterAll(() => { restoreClientEnv?.() })

  test('isGithubAlertType 与 remarkGithubAlerts 边界语义', () => {
    assert.deepEqual([...GITHUB_ALERT_TYPES], ['note', 'tip', 'important', 'warning', 'caution'])
    assert.equal(isGithubAlertType('note'), true)
    assert.equal(isGithubAlertType('caution'), true)
    assert.equal(isGithubAlertType('unknown'), false)
    assert.equal(isGithubAlertType(null), false)
    assert.equal(typeof remarkGithubAlerts, 'function')
  })

  test('渲染 5 类 GitHub Alert（大小写不敏感、多段落、breaks={true}、仅标记帧、双语标题）', async () => {
    const cases = [
      { marker: 'NOTE', type: 'note', enTitle: 'Note', zhTitle: '说明' },
      { marker: 'tip', type: 'tip', enTitle: 'Tip', zhTitle: '提示' },
      { marker: 'Important', type: 'important', enTitle: 'Important', zhTitle: '重要' },
      { marker: 'WARNING', type: 'warning', enTitle: 'Warning', zhTitle: '警告' },
      { marker: 'cAuTiOn', type: 'caution', enTitle: 'Caution', zhTitle: '警示' },
    ]
    for (const c of cases) {
      const view = await mountView({ text: `> [!${c.marker}]\n> Body for ${c.type}`, locale: 'en' })
      try {
        const alertEl = view.host.querySelector(`.md-alert.md-alert--${c.type}[data-alert="${c.type}"][role="note"]`)!
        assert.ok(alertEl !== null && view.host.querySelector('blockquote') === null)
        assert.equal(alertEl.querySelector('.md-alert-title')?.textContent, c.enTitle)
        assert.equal(alertEl.querySelector('.md-alert-body')?.textContent?.trim(), `Body for ${c.type}`)
      } finally {
        view.unmount()
      }
      const zhView = await mountView({ text: `> [!${c.marker}]\n> 中文内容`, locale: 'zh-CN' })
      try {
        assert.equal(zhView.host.querySelector(`.md-alert--${c.type} .md-alert-title`)?.textContent, c.zhTitle)
      } finally {
        zhView.unmount()
      }
    }

    const withView = async (props: MountedViewProps, fn: (host: HTMLElement) => void) => {
      const v = await mountView(props)
      try {
        fn(v.host)
      } finally {
        v.unmount()
      }
    }

    await withView({ text: '> [!WARNING]\n>\n> First paragraph\n>\n> Second paragraph' }, (host) => {
      const paras = [...host.querySelectorAll('.md-alert--warning .md-alert-body p')]
      assert.deepEqual(paras.map((p) => p.textContent), ['First paragraph', 'Second paragraph'])
    })
    await withView({ text: '> [!NOTE]\n> Line 1\n> Line 2', breaks: true }, (host) => {
      const bodyP = host.querySelector('.md-alert--note .md-alert-body p')!
      assert.equal(bodyP.firstChild?.nodeName, '#text')
      assert.equal(bodyP.querySelectorAll('br').length, 1)
    })
    await withView({ text: '> [!NOTE]\n> *italic* next line', breaks: true }, (host) => {
      assert.equal(host.querySelector('.md-alert--note .md-alert-body em')?.textContent, 'italic')
    })
    await withView({ text: '> [!TIP]  \n> *hard* break' }, (host) => {
      assert.equal(host.querySelector('.md-alert--tip .md-alert-body em')?.textContent, 'hard')
      assert.equal(host.querySelectorAll('.md-alert--tip .md-alert-body br').length, 0)
    })
    await withView({ text: '> [!TIP]' }, (host) => {
      assert.equal(host.querySelector('.md-alert--tip .md-alert-body')?.innerHTML, '')
    })
  })

  test('非 Alert 引用（同行内文/行内语法、未知类型、普通引用）保持原样 <blockquote>', async () => {
    for (const md of [
      '> [!NOTE] inline text on same line',
      '> [!NOTE] *inline emphasis*',
      '> [!NOTE] `inline code`',
      '> [!UNKNOWN]\n> Body text',
      '> Regular blockquote\n> second line',
    ]) {
      const view = await mountView({ text: md })
      try {
        assert.ok(view.host.querySelector('.md-alert') === null && view.host.querySelector('blockquote') !== null)
      } finally {
        view.unmount()
      }
    }
  })

  test('splitStreamingMarkdownBlocks 与流式冻结：GitHub Alert 不破坏前缀代码块身份，链接定义仍安全回退', async () => {
    const doc = `${longPara('前置段落')}\n\n\`\`\`cnt\nALERT-CODE\n\`\`\`\n\n> [!IMPORTANT]\n> Critical note\n\n${longPara('尾段')}`
    const blocks = splitStreamingMarkdownBlocks(doc)
    assert.ok(blocks.length > 1)
    assertJoinRoundtrip(doc, blocks)
    assert.equal(splitStreamingMarkdownBlocks(`${longPara('前置段落')}\n\n> [!NOTE]: https://example.com\n\n${longPara('尾段')}`).length, 1)
    assert.equal(splitStreamingMarkdownBlocks(`${longPara('前置段落')}\n\n[!NOTE]\n\n${longPara('尾段')}`).length, 1)

    resetPluginStats()
    const prefix = `${longPara('前置段落')}\n\n\`\`\`cnt\nALERT-CODE\n\`\`\`\n\n> [!IMPORTANT]\n> Critical note`
    const streamView = await mountView({ text: prefix, streaming: true })
    try {
      assert.equal(pluginStats.mounts, 1)
      const rendersBeforeTail = pluginStats.renders
      const full = `${prefix}\n\n${longPara('追加尾段')}`
      await streamView.render({ text: full, streaming: true })
      assert.equal(pluginStats.mounts, 1)
      assert.equal(pluginStats.renders, rendersBeforeTail)
      assert.ok(streamView.host.querySelector('.md-alert--important[data-alert="important"]') !== null)

      await streamView.render({ text: full, streaming: false })
      const wholeView = await mountView({ text: full })
      try {
        assert.equal(streamView.host.innerHTML, wholeView.host.innerHTML)
      } finally {
        wholeView.unmount()
      }
    } finally {
      streamView.unmount()
    }
  })

  test('MarkdownTableWrap 监听内层 <table> 并在流式追加与横向滚动时准确更新左右溢出状态', async () => {
    const originalRO = globalThis.ResizeObserver
    const observed: Element[] = []
    const callbacks: Array<() => void> = []
    class MockRO {
      constructor(cb: ResizeObserverCallback) {
        callbacks.push(() => cb([], this as unknown as ResizeObserver))
      }
      observe(target: Element): void {
        observed.push(target)
      }
      unobserve(): void {}
      disconnect(): void {}
    }
    globalThis.ResizeObserver = MockRO as unknown as typeof ResizeObserver
    try {
      const initialMd = '| 列A | 列B |\n| --- | --- |\n| 1 | 2 |'
      const view = await mountView({ text: initialMd, streaming: true })
      try {
        const wrap = view.host.querySelector<HTMLElement>('.msg-md-table-wrap')!
        const scrollEl = view.host.querySelector<HTMLElement>('.msg-md-table-scroll')!
        const tableEl = view.host.querySelector<HTMLElement>('.msg-md-table-scroll > table')!
        assert.ok(observed.some((el) => el === scrollEl) && observed.some((el) => el === tableEl))

        let clientWidth = 320
        let scrollWidth = 320
        let scrollLeft = 0
        Object.defineProperties(scrollEl, {
          clientWidth: { configurable: true, get: () => clientWidth },
          scrollWidth: { configurable: true, get: () => scrollWidth },
          scrollLeft: { configurable: true, get: () => scrollLeft },
        })
        const overflow = () => [wrap.getAttribute('data-overflow-left'), wrap.getAttribute('data-overflow-right')]

        act(() => callbacks.forEach((cb) => cb()))
        assert.deepEqual(overflow(), [null, null])

        scrollWidth = 560
        await view.render({ text: `${initialMd}\n| 很长的单元格内容撑宽表格 | packages/web/src/conversation/MarkdownView.tsx |`, streaming: true })
        assert.deepEqual(overflow(), [null, 'true'])

        scrollLeft = 100
        act(() => scrollEl.dispatchEvent(new Event('scroll')))
        assert.deepEqual(overflow(), ['true', 'true'])

        scrollLeft = 240
        act(() => scrollEl.dispatchEvent(new Event('scroll')))
        assert.deepEqual(overflow(), ['true', null])

        scrollLeft = 0
        scrollWidth = 320
        act(() => callbacks.forEach((cb) => cb()))
        assert.deepEqual(overflow(), [null, null])
      } finally {
        view.unmount()
      }
    } finally {
      globalThis.ResizeObserver = originalRO
    }
  })

  test('重复标题跨流式分块时 slug id 与整篇逐字节等价，且前缀代码块保持零重解析', async () => {
    assert.equal(slugifyMarkdownHeading('1. 架构设计 (Core)'), '1-架构设计-core')
    assert.equal(slugifyMarkdownHeading('   '), '')

    resetPluginStats()
    const prefix = ['## Summary', longPara('第一段'), '```cnt\nSLUG-CODE\n```', '### 架构设计'].join('\n\n')
    const streamView = await mountView({ text: prefix, streaming: true })
    try {
      assert.equal(pluginStats.mounts, 1)
      const rendersAfterPrefix = pluginStats.renders
      const full = [prefix, '## Summary', '#### Summary 1', '## Summary', '### 架构设计', longPara('尾段')].join('\n\n')
      await streamView.render({ text: full, streaming: true })
      assert.equal(pluginStats.mounts, 1)
      assert.equal(pluginStats.renders, rendersAfterPrefix)

      await streamView.render({ text: full, streaming: false })
      const wholeView = await mountView({ text: full })
      try {
        assert.equal(streamView.host.innerHTML, wholeView.host.innerHTML)
        assert.deepEqual(
          [...streamView.host.querySelectorAll('h1, h2, h3, h4, h5, h6')].map((el) => el.id),
          ['summary', '架构设计', 'summary-1', 'summary-1-1', 'summary-2', '架构设计-1'],
        )
      } finally {
        wholeView.unmount()
      }
    } finally {
      streamView.unmount()
    }
  })
})

describe('MarkdownView empty-line placeholder <br /> folding', () => {
  let restoreClientEnv: (() => void) | undefined
  beforeAll(() => { restoreClientEnv = installSeededClientEnv() })
  afterAll(() => { restoreClientEnv?.() })

  test('placeholder <br /> in empty lists/blank lines/table cells folds cleanly while literal inline <br /> in prose stays intact', async () => {
    const emptyListMd = [
      '* first',
      '* <br />',
      '* last',
      '',
      '1. one',
      '2. <br />',
      '',
      '- [ ] done',
      '- [ ] <br />',
      '',
      'para 1',
      '',
      '<br />',
      '',
      'para 2',
      '',
      '> <br />',
      '',
      '| <br /> | line 1<br>line 2 |',
      '| --- | --- |',
      '| a | b |',
      '',
      '为什么空序列 * 阅读模式显示 <br />?',
    ].join('\n')

    assert.equal(splitStreamingMarkdownBlocks('para 1\n\n<br />\n\npara 2').length, 3)

    const mounted = await mountView({ text: emptyListMd })
    try {
      const { host } = mounted
      const bulletItems = [...host.querySelectorAll('ul:not(.contains-task-list) > li')]
      assert.equal(bulletItems.length, 3)
      assert.equal(bulletItems[1]!.textContent?.trim(), '')

      const orderedItems = [...host.querySelectorAll('ol > li')]
      assert.equal(orderedItems.length, 2)
      assert.equal(orderedItems[1]!.textContent?.trim(), '')

      const taskItems = [...host.querySelectorAll('ul.contains-task-list > li')]
      assert.equal(taskItems.length, 2)
      assert.ok(taskItems[1]!.querySelector('input[type="checkbox"]') !== null)
      assert.equal(taskItems[1]!.textContent?.includes('<br'), false)

      const blockquote = host.querySelector('blockquote')!
      assert.ok(blockquote !== null && !blockquote.textContent?.includes('<br') &&
        blockquote.querySelector('br') !== null)

      const headerCells = [...host.querySelectorAll('thead th')]
      assert.equal(headerCells.length, 2)
      assert.equal(headerCells[0]!.textContent?.trim(), '')
      assert.ok(headerCells[1]!.querySelector('br') !== null && !headerCells[1]!.textContent?.includes('<br'))

      const lastParagraph = [...host.querySelectorAll('p')].at(-1)!
      assert.equal(lastParagraph.textContent, '为什么空序列 * 阅读模式显示 <br />?')
      assert.equal(lastParagraph.querySelectorAll('br').length, 0)
    } finally {
      mounted.unmount()
    }
  })
})
