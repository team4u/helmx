/**
 * Markdown 围栏代码块的流式/中断状态传递：宿主按 remark position 判定围栏是否闭合，
 * 把 `streaming` / `interrupted` 透明传给 markdown.codeBlock 扩展渲染器（零插件 ID 特判），
 * 并覆盖 timeline-model 的 `AssistantTurn.interrupted` 推导与非 JSON 代码块不受影响。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterAll, beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act, useEffect } from 'react'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ConversationEntry, PluginUiContribution } from '@helmx/protocol'
import type { MarkdownCodeBlockProps } from '@helmx/protocol/browser'
import { isFencedCodeBlockClosed, splitStreamingMarkdownBlocks } from '../src/conversation/markdown-model.js'
import { MarkdownView } from '../src/conversation/MarkdownView.js'
import { buildTimelineItems, type AssistantTurn } from '../src/conversation/timeline-model.js'
import { resetPluginClientCache, seedPluginClientModule } from '../src/lib/plugin-client.js'
import { getBaselineFetch, mountDomRoot, waitForCondition } from './helpers/dom-harness.js'
import { stubFetch } from './helpers/fetch-stub.js'
import { makePlugin } from './helpers/fixtures.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { importCompiledPluginClient, mountPluginNamespaceGlobals, PLUGIN_CLIENT_CACHE_DIR } from './helpers/plugin-namespace.js'
import { makeTestStore } from './helpers/store.js'

Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })
const e = React.createElement
mountPluginNamespaceGlobals(await import('@helmx/plugin-client'))
const JSON_RENDER_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../plugins/src/json-render/client')

interface ProbeProps extends MarkdownCodeBlockProps { __probe?: never }
const received: Array<Record<string, unknown>> = []
let mounts = 0
let unmounts = 0

function FlowProbe(props: Record<string, unknown>): React.ReactNode {
  const { language, code, streaming, interrupted } = props
  received.push({ language, code, streaming, interrupted })
  useEffect(() => {
    mounts += 1
    return () => { unmounts += 1 }
  }, [])
  return e('div', { className: 'flow-probe', 'data-flow': `${streaming === true ? 'streaming' : interrupted === true ? 'interrupted' : 'complete'}` }, String(code))
}

const resetProbe = (): void => { received.length = 0; mounts = 0; unmounts = 0 }

const probeContribution: PluginUiContribution = {
  pluginId: 'builtin:test-flow-probe',
  surface: 'markdown.codeBlock',
  spec: { id: 'flow-probe', languages: ['ui'], client: { module: 'index.tsx', export: 'FlowProbe' } },
}

function installSeededClientEnv(): () => void {
  const realFetch = getBaselineFetch()
  seedPluginClientModule('builtin:test-flow-probe', 'index.tsx', { FlowProbe })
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

async function mountView(initial: { text: string; streaming?: boolean; interrupted?: boolean }) {
  const store = makeTestStore({ uiContributions: [probeContribution] })
  const tree = (props: { text: string; streaming?: boolean; interrupted?: boolean }) =>
    e(HostStoreProviders, { value: store }, e(MarkdownView, props))
  const m = await mountDomRoot(tree(initial))
  return { host: m.host, render: (props: { text: string; streaming?: boolean; interrupted?: boolean }) => m.rerender(tree(props)), unmount: m.unmount }
}

const lastReceived = (): Record<string, unknown> => received.at(-1)!
const flowsInDom = (host: HTMLElement): string[] =>
  Array.from(host.querySelectorAll('.flow-probe')).map((el) => el.getAttribute('data-flow') ?? '')

describe('isFencedCodeBlockClosed 纯函数', () => {
  const pos = (startLine: number, endLine: number) => ({ start: { line: startLine, column: 1 }, end: { line: endLine, column: 1 } })

  test('闭合围栏：反引号/波浪线/缩进/后跟正文', () => {
    assert.ok(isFencedCodeBlockClosed('```ui\n{"a":1}\n```', pos(1, 3)))
    assert.ok(isFencedCodeBlockClosed('~~~ui\n{"a":1}\n~~~', pos(1, 3)))
    assert.ok(isFencedCodeBlockClosed('  ```ui\n{"a":1}\n  ```', pos(1, 3)))
    assert.ok(isFencedCodeBlockClosed('```ui\n{"a":1}\n```   \n\n尾段', pos(1, 3)))
    assert.ok(isFencedCodeBlockClosed('````ui\n{"a":1}\n`````\n', pos(1, 3)))
    assert.ok(isFencedCodeBlockClosed('```ui\n{"a":1}\n```\n', pos(1, 3)))
  })

  test('未闭合围栏：内容行、尾随空行、尾随换行、长度不足或字符不一致', () => {
    assert.ok(!isFencedCodeBlockClosed('```ui\n{"a":1', pos(1, 2)))
    assert.ok(!isFencedCodeBlockClosed('```ui\n{"a":1}\n', pos(1, 3)))
    assert.ok(!isFencedCodeBlockClosed('```ui\n{"a":1', pos(1, 2)))
    assert.ok(!isFencedCodeBlockClosed('````ui\n{"a":1}\n```', pos(1, 3)))
    assert.ok(!isFencedCodeBlockClosed('~~~ui\n{"a":1}\n```', pos(1, 3)))
    assert.ok(!isFencedCodeBlockClosed('```ui\n```ui\n', pos(1, 2)))
  })

  test('引用块 / 列表项内的围栏：已闭合判定为闭合，截断判定为未闭合', () => {
    assert.ok(isFencedCodeBlockClosed('> ```ui\n> {"a":1}\n> ```', pos(1, 3)))
    assert.ok(isFencedCodeBlockClosed('- ```ui\n  {"a":1}\n  ```', pos(1, 3)))
    assert.ok(isFencedCodeBlockClosed('1. ```ui\n   {"a":1}\n   ```', pos(1, 3)))
    assert.ok(isFencedCodeBlockClosed('> 引用\n>\n> ```ui\n> {"a":1}\n> ```   \n\n尾段', pos(3, 5)))
    assert.ok(!isFencedCodeBlockClosed('> ```ui\n> {"a":1', pos(1, 2)))
    assert.ok(!isFencedCodeBlockClosed('- ```ui\n  {"a":1', pos(1, 2)))
    assert.ok(!isFencedCodeBlockClosed('> ```ui\n> {"a":1}\n> ~~~', pos(1, 3)))
  })

  test('position 越界视为闭合（非流式整篇路径的空块原文）', () => {
    assert.ok(isFencedCodeBlockClosed('', pos(1, 3)))
    assert.ok(isFencedCodeBlockClosed('```ui\n```', pos(1, 9)))
  })

  test('与 splitStreamingMarkdownBlocks 协同：未闭合围栏归并尾块，闭合后下一帧成为冻结前缀块', () => {
    const open = '段落甲\n\n```ui\n{"component":"Card","children":['
    const blocksOpen = splitStreamingMarkdownBlocks(open)
    assert.equal(blocksOpen.length, 2)
    assert.ok(blocksOpen[1]!.startsWith('```ui'))
    const closed = `${open}]}\n\`\`\`\n\n段落乙`
    const blocksClosed = splitStreamingMarkdownBlocks(closed)
    assert.equal(blocksClosed.length, 3)
    assert.equal(blocksClosed[1], '```ui\n{"component":"Card","children":[]}\n\`\`\`\n\n')
  })
})

describe('MarkdownView → markdown.codeBlock 扩展：streaming / interrupted 透传', () => {
  let restore: () => void
  beforeAll(() => { restore = installSeededClientEnv() })
  afterAll(() => { restore() })

  test('流式未闭合围栏 → streaming=true；闭合后同一帧内变为 complete 且不重挂载', async () => {
    resetProbe()
    const prefix = '先看指标：\n\n'
    const view = await mountView({ text: `${prefix}\`\`\`ui\n{"component":"Card","title":"季`, streaming: true })
    try {
      assert.deepEqual(flowsInDom(view.host), ['streaming'])
      assert.equal(lastReceived()['streaming'], true)
      assert.equal(lastReceived()['interrupted'], undefined)
      const mountsAfterOpen = mounts

      await view.render({ text: `${prefix}\`\`\`ui\n{"component":"Card","title":"季度"}\n\`\`\``, streaming: true })
      assert.deepEqual(flowsInDom(view.host), ['complete'])
      assert.equal(mounts, mountsAfterOpen, '闭合不改变组件身份')
      assert.equal(lastReceived()['streaming'], undefined)
      assert.equal(lastReceived()['interrupted'], undefined)

      await view.render({ text: `${prefix}\`\`\`ui\n{"component":"Card","title":"季度"}\n\`\`\`\n\n结论段落`, streaming: false })
      assert.deepEqual(flowsInDom(view.host), ['complete'])
      assert.equal(mounts, mountsAfterOpen)
    } finally {
      view.unmount()
    }
  })

  test('中断后历史帧（streaming=false, interrupted=true）→ interrupted=true，且首帧即走分块路径', async () => {
    resetProbe()
    const text = '说明\n\n```ui\n{"component":"Card","title":"被截断'
    const view = await mountView({ text, interrupted: true })
    try {
      assert.deepEqual(flowsInDom(view.host), ['interrupted'])
      assert.equal(lastReceived()['streaming'], undefined)
      assert.equal(lastReceived()['interrupted'], true)
      assert.ok(view.host.querySelector('.msg-md-pre-fallback') === null)
    } finally {
      view.unmount()
    }

    // 流式 → 中断的切换：组件不重挂载，仅状态翻转
    resetProbe()
    const view2 = await mountView({ text, streaming: true })
    try {
      assert.deepEqual(flowsInDom(view2.host), ['streaming'])
      const mountsBefore = mounts
      await view2.render({ text, streaming: false, interrupted: true })
      assert.deepEqual(flowsInDom(view2.host), ['interrupted'])
      assert.equal(mounts, mountsBefore)
    } finally {
      view2.unmount()
    }
  })

  test('中断文本末段里引用块/列表项内已闭合的围栏仍是完整卡片，不会被标成中断占位', async () => {
    for (const text of [
      '> ```ui\n> {"component":"Card","title":"引用内卡片"}\n> ```',
      '- ```ui\n  {"component":"Card","title":"列表内卡片"}\n  ```',
    ]) {
      resetProbe()
      const view = await mountView({ text, interrupted: true })
      try {
        assert.deepEqual(flowsInDom(view.host), ['complete'])
        assert.equal(lastReceived()['interrupted'], undefined)
        assert.equal(lastReceived()['streaming'], undefined)
      } finally {
        view.unmount()
      }
    }
    resetProbe()
    const truncated = await mountView({ text: '> ```ui\n> {"component":"Card","title":"引用内被截断', interrupted: true })
    try {
      assert.deepEqual(flowsInDom(truncated.host), ['interrupted'])
    } finally {
      truncated.unmount()
    }
  })

  test('中断但围栏已闭合的代码块不受影响（interrupted 仅作用于未闭合围栏）', async () => {
    resetProbe()
    const text = '```ui\n{"component":"Card"}\n```\n\n后续文字被截断'
    const view = await mountView({ text, interrupted: true })
    try {
      assert.deepEqual(flowsInDom(view.host), ['complete'])
      assert.equal(lastReceived()['interrupted'], undefined)
    } finally {
      view.unmount()
    }
  })

  test('文档中段流式截断的已闭合代码块不标 streaming；只有末尾未闭合块才标', async () => {
    resetProbe()
    const text = '```ui\n{"component":"Text","text":"a"}\n```\n\n中间段落\n\n```ui\n{"component":"Text","text":"b'
    const view = await mountView({ text, streaming: true })
    try {
      assert.deepEqual(flowsInDom(view.host), ['complete', 'streaming'])
    } finally {
      view.unmount()
    }
  })
})

describe('timeline-model：AssistantTurn.interrupted 推导', () => {
  const assistantEntry = (id: string, text: string, stopReason: string): ConversationEntry => ({
    id,
    kind: 'pi.assistant',
    model: [{ role: 'assistant', content: [{ type: 'text', text }], timestamp: 1731234510000, stopReason }],
  })
  const turns = (entries: ConversationEntry[]): AssistantTurn[] =>
    buildTimelineItems(entries).filter((i): i is AssistantTurn => i.kind === 'assistant')

  test('中止/失败收尾且保留截断文本 → interrupted=true（非 live）', () => {
    const items = turns([
      { id: 'h1', kind: 'helmx.input', data: { text: '继续', origin: 'human' } },
      assistantEntry('a1', '```ui\n{"component":"Card"', 'aborted'),
    ])
    assert.equal(items.length, 1)
    assert.equal(items[0]!.live, false)
    assert.equal(items[0]!.interrupted, true)
  })

  test('正常结束 → 无 interrupted 标志', () => {
    const items = turns([
      { id: 'h1', kind: 'helmx.input', data: { text: '继续', origin: 'human' } },
      assistantEntry('a1', '```ui\n{"component":"Card"}\n```', 'stop'),
    ])
    assert.equal(items[0]!.interrupted, undefined)
  })

  test('失败尝试后重试成功：被取代的失败文本已剪除，turn 不标 interrupted', () => {
    const items = turns([
      { id: 'h1', kind: 'helmx.input', data: { text: '继续', origin: 'human' } },
      assistantEntry('a1', '```ui\n{"component":"Card"', 'error'),
      assistantEntry('a2', '```ui\n{"component":"Card"}\n```', 'stop'),
    ])
    assert.equal(items.length, 1)
    assert.equal(items[0]!.interrupted, undefined)
    assert.ok(items[0]!.segments.some((s) => s.kind === 'text' && s.text.includes('"component":"Card"}')))
  })

  test('仍 live 的 turn（失败尝试后正在重试）不标 interrupted', () => {
    const items = buildTimelineItems([
      { id: 'h1', kind: 'helmx.input', data: { text: '继续', origin: 'human' } },
      assistantEntry('a1', '```ui\n{"component":"Card"', 'error'),
    ], { working: true })
    const live = items.filter((i): i is AssistantTurn => i.kind === 'assistant' && i.live)
    for (const turn of live) assert.equal(turn.interrupted, undefined)
  })
})

test('非 JSON 代码块与未注册语言：无命中扩展，宿主普通代码块不出现流式状态属性', async () => {
  const store = makeTestStore({ uiContributions: [probeContribution] })
  const text = '```python\nprint("hi")\n```'
  const m = await mountDomRoot(e(HostStoreProviders, { value: store }, e(MarkdownView, { text, streaming: true })))
  {
    const host = m.host
    assert.match(host.textContent ?? '', /print\("hi"\)/)
    assert.ok(host.querySelector('.flow-probe') === null)
    assert.ok(host.querySelector('[data-flow]') === null)
    resetProbe()
    assert.equal(received.length, 0)
  }
  m.unmount()
})

describe('真实宿主路径：MarkdownView → CodeBlockRenderer → 真实编译的 json-render index.tsx（JsonRenderCodeBlock 分流）', () => {
  const realContribs: PluginUiContribution[] = [{
    pluginId: 'builtin:json-render',
    surface: 'markdown.codeBlock',
    spec: { id: 'json-cards', languages: ['ui'], client: { module: 'index.tsx', export: 'JsonRenderCodeBlock' } },
  }]
  // 两个指标、一行表格；在「离线」value 到达前截断
  const specText = '{\"component\":\"Card\",\"title\":\"季度报告\",\"children\":[{\"component\":\"MetricGrid\",\"cols\":2,\"children\":[{\"component\":\"MetricCard\",\"label\":\"在线\",\"value\":\"3\"},{\"component\":\"MetricCard\",\"label\":\"离线\",\"value\":\"1'
  const closedSpec = `${specText}\"}]}]}`

  test('未闭合流式帧渲染只读渐进占位；中断帧切换状态；闭合帧切换为真实卡片外壳', { timeout: 180_000 }, async () => {
    const mod = await importCompiledPluginClient('builtin:json-render', JSON_RENDER_ROOT, 'index.tsx', PLUGIN_CLIENT_CACHE_DIR)
    seedPluginClientModule('builtin:json-render', 'index.tsx', mod)
    // 宿主以 plugins[].clientHashes 作为 expectedHash 命中 O(1) 缓存：真实路径零网络请求
    const store = makeTestStore({
      uiContributions: realContribs,
      plugins: [makePlugin({ id: 'builtin:json-render', name: 'JSON Card', status: 'active', clientHashes: { 'index.tsx': 'seeded' } })],
    })
    const tree = (props: { text: string; streaming?: boolean; interrupted?: boolean }) =>
      e(HostStoreProviders, { value: store }, e(MarkdownView, props))
    const openFence = `概览如下：\n\n\`\`\`ui\n${specText}`
    const m = await mountDomRoot(tree({ text: openFence, streaming: true }))
    try {
      await waitForCondition(() => m.host.querySelector('.jr-stream') !== null)
      const root = m.host.querySelector('.jr-stream')!
      assert.ok(root.getAttribute('data-streaming') === 'true')
      assert.ok(root.getAttribute('data-interrupted') === null)
      const text = m.host.textContent ?? ''
      assert.match(text, /季度报告/)
      assert.match(text, /在线/)
      assert.ok(text.includes('1…'), '未闭合叶子以省略号标记')
      assert.ok(m.host.querySelector('.jr-stream-preview[inert]') !== null)
      assert.ok(m.host.querySelector('.jr-shell') === null, '闭合前不挂载真实卡片外壳')

      // 中断：同一挂载实例切换状态，不重挂载
      const streamNode = m.host.querySelector('.jr-stream')
      await m.rerender(tree({ text: openFence, streaming: false, interrupted: true }))
      await waitForCondition(() => m.host.querySelector('.jr-stream')?.getAttribute('data-interrupted') === 'true')
      assert.ok(m.host.querySelector('.jr-stream') === streamNode, '流式→中断切换保持 DOM 节点身份')
      assert.match(m.host.textContent ?? '', /Output interrupted|输出已中断/)
      assert.ok(m.host.querySelector('.jr-stream-preview[inert]') !== null)

      // 闭合：宿主交还 streaming/interrupted 皆缺省，入口切到真实卡片外壳
      await m.rerender(tree({ text: `概览如下：\n\n\`\`\`ui\n${closedSpec}\n\`\`\`\n\n尾段`, streaming: false, interrupted: true }))
      await waitForCondition(() => m.host.querySelector('.jr-shell') !== null)
      assert.ok(m.host.querySelector('.jr-stream') === null)
      assert.ok(m.host.querySelector('.jr-stream-preview[inert]') === null)
      const cardText = m.host.textContent ?? ''
      assert.match(cardText, /季度报告/)
      assert.ok(cardText.includes('离线') && cardText.includes('1') && !cardText.includes('1…'))
      assert.ok((m.host.textContent ?? '').includes('尾段'))
    } finally {
      m.unmount()
      resetPluginClientCache()
    }
  })
})

describe('集成验收：真实 index.tsx::JsonRenderCodeBlock 作为 markdown.codeBlock 目标，从流式/中断到完成（#86）', () => {
  const indexContribs: PluginUiContribution[] = [{
    pluginId: 'builtin:json-render',
    surface: 'markdown.codeBlock',
    spec: { id: 'json-cards', languages: ['ui'], client: { module: 'index.tsx', export: 'JsonRenderCodeBlock' } },
  }]
  const card = '{\"component\":\"Card\",\"title\":\"集成验收\",\"children\":[{\"component\":\"Text\",\"text\":\"acceptance-marker\"}]}'
  const cardOpen = card.slice(0, -1) // 未闭合：去掉最后一个 `}`
  const seedIndex = async () => {
    const mod = await importCompiledPluginClient('builtin:json-render', JSON_RENDER_ROOT, 'index.tsx', PLUGIN_CLIENT_CACHE_DIR)
    seedPluginClientModule('builtin:json-render', 'index.tsx', mod)
    return makeTestStore({
      uiContributions: indexContribs,
      plugins: [makePlugin({ id: 'builtin:json-render', name: 'JSON Card', status: 'active', clientHashes: { 'index.tsx': 'seeded' } })],
    })
  }
  const tree = (store: ReturnType<typeof makeTestStore>, text: string, streaming?: boolean, interrupted?: boolean) =>
    e(HostStoreProviders, { value: store }, e(MarkdownView, { text, streaming, interrupted }))
  const isRealCard = (host: HTMLElement): boolean =>
    host.querySelector('.jr-shell[data-card-id] .jr-card-wrap') !== null && host.querySelector('.jr-stream') === null

  test('未闭合流式帧：渐进只读占位、不挂载真实卡片与工具栏', { timeout: 120_000 }, async () => {
    const store = await seedIndex()
    const text = `概览：\n\n\`\`\`ui\n${cardOpen}`
    const m = await mountDomRoot(tree(store, text, true))
    try {
      await waitForCondition(() => m.host.querySelector('.jr-stream[data-streaming]') !== null)
      assert.match(m.host.textContent ?? '', /集成验收/)
      assert.ok(m.host.querySelector('.jr-stream-preview[inert]') !== null, '渐进预览 inert 零交互')
      assert.ok(!isRealCard(m.host) && m.host.querySelector('.jr-shell[data-card-id]') === null, '闭合前不挂载卡片外壳/工具栏')
      assert.ok(m.host.querySelector('.jr-shell-toolbar') === null, '闭合前无固定/全屏等工具栏入口')
    } finally { m.unmount(); resetPluginClientCache() }
  })

  test('中断帧：保留源码、标示中断、不挂载真实卡片', { timeout: 120_000 }, async () => {
    const store = await seedIndex()
    const text = `概览：\n\n\`\`\`ui\n${cardOpen}`
    const m = await mountDomRoot(tree(store, text, false, true))
    try {
      await waitForCondition(() => m.host.querySelector('.jr-stream[data-interrupted]') !== null)
      assert.match(m.host.textContent ?? '', /输出已中断|Output interrupted/)
      assert.ok(!isRealCard(m.host) && m.host.querySelector('.jr-shell[data-card-id]') === null, '中断后即使可解析也不挂载真实卡片')
    } finally { m.unmount(); resetPluginClientCache() }
  })

  test('闭合帧：同一挂载实例切换为真实卡片（CardShell + JsonCardView），无占位残留', { timeout: 120_000 }, async () => {
    const store = await seedIndex()
    const open = `概览：\n\n\`\`\`ui\n${cardOpen}`
    const closed = `概览：\n\n\`\`\`ui\n${card}\n\`\`\`\n\n尾段`
    const m = await mountDomRoot(tree(store, open, true))
    try {
      await waitForCondition(() => m.host.querySelector('.jr-stream[data-streaming]') !== null)
      await m.rerender(tree(store, closed, false, false))
      await waitForCondition(() => isRealCard(m.host))
      assert.match(m.host.textContent ?? '', /acceptance-marker/)
      assert.match(m.host.textContent ?? '', /尾段/)
      assert.ok(m.host.querySelector('.jr-shell-toolbar') !== null, '闭合后出现统一工具栏')
    } finally { m.unmount(); resetPluginClientCache() }
  })

  test('容器内已闭合围栏（引用块/列表）在流式与中断末段都渲染真实卡片（#96/#107）', { timeout: 120_000 }, async () => {
    const fenceLines = ['```ui', card, '```']
    for (const decorate of [(l: string) => `> ${l}`, (l: string, i: number) => (i === 0 ? `- ${l}` : `  ${l}`)]) {
      const text = `概览：\n\n${fenceLines.map(decorate).join('\n')}`
      for (const [streaming, interrupted] of [[true, undefined], [false, true]] as const) {
        // 每个挂载独立 seed：上一轮 finally 已 resetPluginClientCache()，复用 store 会回退到真实网络请求
        const store = await seedIndex()
        const m = await mountDomRoot(tree(store, text, streaming, interrupted))
        try {
          await waitForCondition(() => isRealCard(m.host)) // 容器内已闭合围栏必须渲染真实卡片
          assert.ok((m.host.textContent ?? '').includes('acceptance-marker'))
          assert.ok(m.host.querySelector('.jr-stream') === null, '容器内已闭合围栏不得被判为未闭合')
        } finally { m.unmount(); resetPluginClientCache() }
      }
    }
  })
})
