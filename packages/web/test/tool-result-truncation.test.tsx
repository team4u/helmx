/**
 * 服务端 server-truncated preview 组件交互测试（happy-dom）：
 * - bash/generic/read 输出：截断识别、预览折叠保留、Artifact 尾标共存；
 * - 点击「展开全文」按 resultEntryId 请求 GET /api/conversations/:id/entries/:entryId，
 *   成功后经 store.backfillConversationEntry 原位回填并在重渲染呈现全文；
 * - 失败/响应 id 不一致：错误显式可见、可重试、绝不回填、绝不伪造全文；
 * - 复制门禁：截断未取回前结果文本复制入口禁用，取回全文后启用；无截断标记时行为不变。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as React from 'react'
import type { ConversationEntry } from '@helmx/protocol'
import { makeTestStore } from './helpers/store.js'
import { HostStoreProviders } from './helpers/host-store.js'
import {
  actClick,
  flushMicrotasks,
  mountDomRoot,
  resetHappyDom,
  withMountedRoot,
} from './helpers/dom-harness.js'
import { jsonOk, withFetchJson } from './helpers/fetch-stub.js'
import { buildTimelineItems, type ToolTrace } from '../src/conversation/timeline-model.js'
import { ToolExpandedBody } from '../src/conversation/ToolExpandedBody.js'

const e = React.createElement
afterEach(() => resetHappyDom())

const PREVIEW_TEXT = Array.from({ length: 10 }, (_, i) => `预览第 ${i + 1} 行`).join('\n')
const FULL_TEXT = Array.from({ length: 40 }, (_, i) => `full-line-${i}`).join('\n')
const FULL_ENTRY: ConversationEntry = {
  id: '42',
  kind: 'pi.tool-result',
  model: [{ role: 'toolResult', toolCallId: 'call-1', toolName: 'bash', content: [{ type: 'text', text: FULL_TEXT }] }],
}

const truncTrace = (overrides: Partial<ToolTrace> = {}): ToolTrace => ({
  key: 't1',
  toolName: 'bash',
  status: 'done',
  isError: false,
  resultText: PREVIEW_TEXT,
  resultTruncation: { truncated: true, totalChars: 9000, totalLines: 300 },
  resultEntryId: '42',
  ...overrides,
})

function traceFromEntries(entries: ConversationEntry[]): ToolTrace {
  for (const item of buildTimelineItems(entries)) {
    if (item.kind !== 'assistant') continue
    for (const seg of item.segments) {
      if (seg.kind === 'tool') return seg.tool
      if (seg.kind === 'step-group') {
        for (const step of seg.steps) if (step.kind === 'tool') return step.tool
      }
    }
  }
  throw new Error('未生成工具轨迹')
}

const assistantCallEntry: ConversationEntry = {
  id: '2',
  kind: 'pi.assistant',
  model: [{
    role: 'assistant',
    content: [{ type: 'toolCall', id: 'call-1', name: 'bash', arguments: { command: 'pnpm test' } }],
  }],
}

const truncatedEntries = (): ConversationEntry[] => [
  assistantCallEntry,
  {
    id: '42',
    kind: 'pi.tool-result',
    model: [{
      role: 'toolResult',
      toolCallId: 'call-1',
      toolName: 'bash',
      content: [{ type: 'text', text: PREVIEW_TEXT }],
      truncated: true,
      totalChars: 9000,
      totalLines: 300,
    }],
  },
]

function makeStore(backfill?: (conversationId: number, entry: ConversationEntry) => void) {
  const store = makeTestStore()
  if (backfill !== undefined) {
    ;(store.actions as unknown as {
      backfillConversationEntry: (conversationId: number, entry: ConversationEntry) => void
    }).backfillConversationEntry = backfill
  }
  return store
}

const bodyUi = (store: ReturnType<typeof makeTestStore>, tool: ToolTrace): React.ReactElement =>
  e(HostStoreProviders, { value: store }, e(ToolExpandedBody, { tool, conversationId: 1 }))

const findButton = (host: HTMLElement, text: string): HTMLButtonElement | undefined =>
  [...host.querySelectorAll('button')].find((b) => b.textContent?.includes(text)) as HTMLButtonElement | undefined

async function clickAndFlush(host: HTMLElement, label: string): Promise<void> {
  const btn = findButton(host, label)
  assert.ok(btn, `button "${label}" should exist`)
  await actClick(btn)
  await flushMicrotasks()
  await flushMicrotasks()
}

test('bash 截断：单一全文入口（主展开按钮即取回），预览折叠事实保留，Artifact 尾标共存', async () => {
  await withMountedRoot(bodyUi(makeStore(), truncTrace({ artifactRef: 'art_demo-1' })), ({ host }) => {
    const text = host.textContent ?? ''
    assert.match(text, /Output too long; full content saved as an artifact — showing a short preview/)
    assert.doesNotMatch(text, /300 lines in total/, '不把截断尾部行数误报为产物全文行数')
    assert.ok(findButton(host, 'Load more preview'), 'artifact 场景拉取按钮诚实命名为 Load more preview')
    assert.equal(findButton(host, 'Expand full text'), undefined)
    assert.equal(findButton(host, 'Expand preview'), undefined)
    assert.match(text, /2 lines collapsed above/, '预览折叠事实如实（尾 8 行）')
    const artifactBtn = findButton(host, 'Open full artifact')
    assert.ok(artifactBtn, 'Artifact 尾标不受截断影响')
    assert.equal(artifactBtn.textContent, 'Open full artifact')
    assert.equal(artifactBtn.title, 'art_demo-1')
    assert.equal(artifactBtn.classList.contains('btn-inline'), true)
  })
})

test('无截断标记：既有展示与复制完全不变', async () => {
  const tool = truncTrace({ resultTruncation: undefined, resultEntryId: undefined })
  await withMountedRoot(bodyUi(makeStore(), tool), ({ host }) => {
    assert.doesNotMatch(host.textContent ?? '', /showing a preview only/)
    assert.ok(findButton(host, 'Expand all (10 lines)'), '本地折叠标签不变')
    assert.equal(findButton(host, 'Expand preview'), undefined, '无取回入口')
  })
})

test('RawToolData 原始输出复制在截断未取回前禁用，不静默复制预览', async () => {
  await withMountedRoot(bodyUi(makeStore(), truncTrace()), async ({ host }) => {
    await clickAndFlush(host, 'Raw data')
    const gate = findButton(host, 'Copy raw output')
    assert.ok(gate, '原始输出复制入口存在')
    assert.equal(gate.disabled, true, '截断未取回前禁用')
    assert.match(gate.title ?? '', /server-truncated preview/)
    assert.match(host.textContent ?? '', /showing a preview only/, '原始数据区同样呈现截断事实')
  })
})

test('Artifact Spill 原始输出是产物预览，禁用复制并保留full artifact入口', async () => {
  const tool = truncTrace({ resultTruncation: undefined, artifactRef: 'art_demo-1' })
  await withMountedRoot(bodyUi(makeStore(), tool), async ({ host }) => {
    await clickAndFlush(host, 'Raw data')
    const copy = findButton(host, 'Copy raw output')
    assert.ok(copy)
    assert.equal(copy.disabled, true, 'spill entry 仅有预览，不能把它当全文复制')
    assert.match(copy.title ?? '', /full artifact/)
    const artifactBtn = findButton(host, 'Open full artifact')
    assert.ok(artifactBtn, '完整原文仍由 Artifact 入口提供')
    assert.equal(artifactBtn.textContent, 'Open full artifact')
    assert.equal(artifactBtn.title, 'art_demo-1')
    assert.equal(artifactBtn.classList.contains('btn-inline'), true)
  })
})

test('read：原始输出通道截断时复制内容始终被门禁（即使携带 presentationMeta）', async () => {
  const store = makeStore()
  const metaTool = truncTrace({
    toolName: 'read',
    presentationMeta: { path: '/a.ts', nodeId: 'local', content: 'ignored' },
  })
  await withMountedRoot(bodyUi(store, metaTool), async ({ host, rerender }) => {
    assert.match(host.textContent ?? '', /showing a preview only/)
    const metaGate = findButton(host, 'Copy content')
    assert.ok(metaGate)
    assert.equal(metaGate.disabled, true, '截断预览仍禁用复制，不绕过门禁')

    await rerender(bodyUi(store, truncTrace({ toolName: 'read' })))
    const gate = findButton(host, 'Copy content')
    assert.ok(gate)
    assert.equal(gate.disabled, true, '原始输出为 server-truncated preview 时禁用复制')
  })
})

test('点击展开全文：按 entry id 请求，成功后回填并在重渲染中呈现全文（闭环）', async () => {
  const backfilled: Array<{ conversationId: number; entry: ConversationEntry }> = []
  const store = makeStore((conversationId, entry) => backfilled.push({ conversationId, entry }))
  await withFetchJson(
    { '/api/conversations/1/entries/42': FULL_ENTRY },
    async ({ calls }) => {
      const mounted = await mountDomRoot(bodyUi(store, traceFromEntries(truncatedEntries())))
      try {
        await clickAndFlush(mounted.host, 'Expand full text')
        assert.deepEqual(calls.map((c) => c.url), ['/api/conversations/1/entries/42'])
        assert.equal(backfilled.length, 1)
        assert.equal(backfilled[0]!.conversationId, 1)
        assert.deepEqual(backfilled[0]!.entry, FULL_ENTRY)

        const fullTool = traceFromEntries([assistantCallEntry, FULL_ENTRY])
        assert.equal(fullTool.resultTruncation, undefined, '全文条目重建后截断标记消失')
        await mounted.rerender(bodyUi(store, fullTool))
        assert.match(mounted.host.textContent ?? '', /full-line-39/, '展示全文')
        assert.doesNotMatch(mounted.host.textContent ?? '', /showing a preview only/)
        assert.ok(findButton(mounted.host, 'Expand all'), '回到本地折叠语义（真实总量）')
        await clickAndFlush(mounted.host, 'Raw data')
        const copy = findButton(mounted.host, 'Copy raw output')
        assert.ok(copy)
        assert.equal(copy.disabled, false, '取回全文后复制启用')
        assert.equal(copy.title, 'Copy')
      } finally {
        await mounted.unmount()
      }
    },
    { fallback: jsonOk({ error: { code: 'http_500', message: '未预期的请求' } }, 500) },
  )
})

test('取回失败：错误显式可见、可重试、预览保留且复制仍禁用', async () => {
  const backfilled: ConversationEntry[] = []
  const store = makeStore((_id, entry) => backfilled.push(entry))
  let fail = true
  await withFetchJson(
    {
      '/api/conversations/1/entries/42': () =>
        fail ? jsonOk({ error: { code: 'http_503', message: '服务暂不可用' } }, 503) : jsonOk(FULL_ENTRY),
    },
    ({ calls }) =>
      withMountedRoot(bodyUi(store, truncTrace()), async ({ host }) => {
        await clickAndFlush(host, 'Expand full text')
        assert.equal(backfilled.length, 0, '失败绝不回填')
        const text = host.textContent ?? ''
        assert.match(text, /Failed to fetch full text: 服务暂不可用/)
        assert.match(text, /still the server preview, not the full output/)
        assert.match(text, /预览第 10 行/)
        assert.ok(findButton(host, 'Retry fetch'))
        await clickAndFlush(host, 'Raw data')
        assert.equal(findButton(host, 'Copy raw output')?.disabled, true)

        fail = false
        await clickAndFlush(host, 'Retry fetch')
        assert.equal(backfilled.length, 1, '重试成功后回填')
        assert.equal(calls.length, 2, '失败后可再次发起请求')
      }),
    { fallback: jsonOk({ error: { code: 'http_500' } }, 500) },
  )
})

test('响应条目 id 与请求不一致：拒绝回填并显式报错', async () => {
  const backfilled: ConversationEntry[] = []
  const store = makeStore((_id, entry) => backfilled.push(entry))
  await withFetchJson(
    { '/api/conversations/1/entries/42': { id: '43', kind: 'pi.tool-result', model: [] } },
    () =>
      withMountedRoot(bodyUi(store, truncTrace()), async ({ host }) => {
        await clickAndFlush(host, 'Expand full text')
        assert.equal(backfilled.length, 0)
        assert.match(host.textContent ?? '', /shape or id mismatching the request/)
      }),
  )
})

test('canonical entry id：请求 042 与返回 42 视为同一条目，不误判失败', async () => {
  const backfilled: ConversationEntry[] = []
  const store = makeStore((_id, entry) => backfilled.push(entry))
  await withFetchJson(
    { '/api/conversations/1/entries/42': { id: '42', kind: 'pi.tool-result', model: FULL_ENTRY.model } },
    () =>
      withMountedRoot(bodyUi(store, truncTrace({ resultEntryId: '042' })), async ({ host }) => {
        await clickAndFlush(host, 'Expand full text')
        assert.equal(backfilled.length, 1, '前导零差异不构成失败')
        assert.doesNotMatch(host.textContent ?? '', /与请求不一致/)
      }),
  )
})

test('generic 工具输出：截断同样提供取回入口与失败呈现', async () => {
  await withMountedRoot(bodyUi(makeStore(), truncTrace({ toolName: 'some_tool' })), ({ host }) => {
    assert.match(host.textContent ?? '', /showing a preview only \(300 lines in total\)/)
    const expandBtn = findButton(host, 'Expand full text')
    assert.ok(expandBtn)
    assert.equal(expandBtn.textContent, 'Expand full text', '非产物截断按钮不重复显示行数')
  })
})
