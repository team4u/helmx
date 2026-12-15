import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as React from 'react'
import type { ConversationEntry } from '@helmx/protocol'
import { makeTestStore } from './helpers/store.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { actClick, flushMicrotasks, mountDomRoot, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'
import { jsonOk, withFetchJson } from './helpers/fetch-stub.js'
import { buildTimelineItems, type ToolTrace } from '../src/conversation/timeline-model.js'
import { ToolExpandedBody } from '../src/conversation/ToolExpandedBody.js'

const e = React.createElement
afterEach(() => resetHappyDom())

const PREVIEW_TEXT = Array.from({ length: 10 }, (_, i) => `预览第 ${i + 1} 行`).join('\n')
const FULL_TEXT = Array.from({ length: 40 }, (_, i) => `full-line-${i}`).join('\n')
const FULL_ENTRY: ConversationEntry = {
  id: '42', kind: 'pi.tool-result',
  model: [{ role: 'toolResult', toolCallId: 'call-1', toolName: 'bash', content: [{ type: 'text', text: FULL_TEXT }] }],
}
const assistantCallEntry: ConversationEntry = {
  id: '2', kind: 'pi.assistant',
  model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'call-1', name: 'bash', arguments: { command: 'pnpm test' } }] }],
}
const truncatedEntries = (): ConversationEntry[] => [
  assistantCallEntry,
  { id: '42', kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'call-1', toolName: 'bash', content: [{ type: 'text', text: PREVIEW_TEXT }], truncated: true, totalChars: 9000, totalLines: 300 }] },
]
const truncTrace = (overrides: Partial<ToolTrace> = {}): ToolTrace => ({
  key: 't1', toolName: 'bash', status: 'done', isError: false, resultText: PREVIEW_TEXT,
  resultTruncation: { truncated: true, totalChars: 9000, totalLines: 300 }, resultEntryId: '42', ...overrides,
})
function traceFromEntries(entries: ConversationEntry[]): ToolTrace {
  for (const item of buildTimelineItems(entries)) {
    if (item.kind !== 'assistant') continue
    for (const seg of item.segments) {
      if (seg.kind === 'tool') return seg.tool
      if (seg.kind === 'step-group') for (const s of seg.steps) if (s.kind === 'tool') return s.tool
    }
  }
  throw new Error('未生成工具轨迹')
}
const makeStore = (backfill?: (conversationId: number, entry: ConversationEntry) => void) =>
  makeTestStore(backfill ? { actionOverrides: { backfillConversationEntry: backfill } } : {})
const bodyUi = (store: ReturnType<typeof makeTestStore>, tool: ToolTrace) =>
  e(HostStoreProviders, { value: store }, e(ToolExpandedBody, { tool, conversationId: 1 }))
const findButton = (host: HTMLElement, text: string) =>
  [...host.querySelectorAll('button')].find((b) => b.textContent?.includes(text)) as HTMLButtonElement | undefined
async function clickAndFlush(host: HTMLElement, label: string) {
  const btn = findButton(host, label)
  assert.ok(btn, `button "${label}" should exist`)
  await actClick(btn); await flushMicrotasks(); await flushMicrotasks()
}

test('截断预览、无截断、RawToolData/Artifact Spill/read 复制门禁与 generic 入口', async () => {
  // 1. bash truncated + artifact spill
  await withMountedRoot(bodyUi(makeStore(), truncTrace({ artifactRef: 'art_demo-1' })), ({ host }) => {
    const text = host.textContent ?? ''
    assert.ok(/Output too long; full content saved as an artifact — showing a short preview/.test(text) && !/300 lines in total/.test(text) && /2 lines collapsed above/.test(text))
    assert.ok(findButton(host, 'Load more preview') && !findButton(host, 'Expand full text') && !findButton(host, 'Expand preview'))
    const art = findButton(host, 'Open full artifact')
    assert.ok(art && art.textContent === 'Open full artifact' && art.title === 'art_demo-1' && art.classList.contains('btn-inline'))
  })

  // 2. non-truncated
  await withMountedRoot(bodyUi(makeStore(), truncTrace({ resultTruncation: undefined, resultEntryId: undefined })), ({ host }) => {
    assert.ok(!/showing a preview only/.test(host.textContent ?? '') && findButton(host, 'Expand all (10 lines)') && !findButton(host, 'Expand preview'))
  })

  // 3. RawToolData copy gate (truncated vs artifact spill)
  await withMountedRoot(bodyUi(makeStore(), truncTrace()), async ({ host }) => {
    await clickAndFlush(host, 'Raw data')
    const gate = findButton(host, 'Copy raw output')
    assert.ok(gate && gate.disabled && /server-truncated preview/.test(gate.title ?? '') && /showing a preview only/.test(host.textContent ?? ''))
  })
  await withMountedRoot(bodyUi(makeStore(), truncTrace({ resultTruncation: undefined, artifactRef: 'art_demo-1' })), async ({ host }) => {
    await clickAndFlush(host, 'Raw data')
    const copy = findButton(host, 'Copy raw output'), art = findButton(host, 'Open full artifact')
    assert.ok(copy && copy.disabled && /full artifact/.test(copy.title ?? '') && art?.title === 'art_demo-1' && art.classList.contains('btn-inline'))
  })

  // 4. read copy gate (with & without presentationMeta) + generic tool
  const s = makeStore()
  await withMountedRoot(bodyUi(s, truncTrace({ toolName: 'read', presentationMeta: { path: '/a.ts', nodeId: 'local', content: 'ignored' } })), async ({ host, rerender }) => {
    assert.ok(/showing a preview only/.test(host.textContent ?? '') && findButton(host, 'Copy content')?.disabled)
    await rerender(bodyUi(s, truncTrace({ toolName: 'read' })))
    assert.ok(findButton(host, 'Copy content')?.disabled)
  })
  await withMountedRoot(bodyUi(makeStore(), truncTrace({ toolName: 'some_tool' })), ({ host }) => {
    assert.ok(/showing a preview only \(300 lines in total\)/.test(host.textContent ?? '') && findButton(host, 'Expand full text')?.textContent === 'Expand full text')
  })
})

test('展开全文闭环、失败重试、响应 id 不一致拒绝与 canonical id 归一', async () => {
  // 1. Success backfill loop
  const backfilled: Array<{ conversationId: number; entry: ConversationEntry }> = []
  const store = makeStore((conversationId, entry) => backfilled.push({ conversationId, entry }))
  await withFetchJson({ '/api/conversations/1/entries/42': FULL_ENTRY }, async ({ calls }) => {
    const mounted = await mountDomRoot(bodyUi(store, traceFromEntries(truncatedEntries())))
    try {
      await clickAndFlush(mounted.host, 'Expand full text')
      assert.deepEqual(calls.map((c) => c.url), ['/api/conversations/1/entries/42'])
      assert.ok(backfilled.length === 1 && backfilled[0]!.conversationId === 1)
      assert.deepEqual(backfilled[0]!.entry, FULL_ENTRY)
      const fullTool = traceFromEntries([assistantCallEntry, FULL_ENTRY])
      assert.equal(fullTool.resultTruncation, undefined)
      await mounted.rerender(bodyUi(store, fullTool))
      assert.ok(/full-line-39/.test(mounted.host.textContent ?? '') && !/showing a preview only/.test(mounted.host.textContent ?? '') && findButton(mounted.host, 'Expand all'))
      await clickAndFlush(mounted.host, 'Raw data')
      const copy = findButton(mounted.host, 'Copy raw output')
      assert.ok(copy && !copy.disabled && copy.title === 'Copy')
    } finally { mounted.unmount() }
  }, { fallback: jsonOk({ error: { code: 'http_500' } }, 500) })

  // 2. Failure & retry
  const bfFail: ConversationEntry[] = []
  let fail = true
  await withFetchJson({
    '/api/conversations/1/entries/42': () => (fail ? jsonOk({ error: { code: 'http_503', message: '服务暂不可用' } }, 503) : jsonOk(FULL_ENTRY)),
  }, ({ calls }) => withMountedRoot(bodyUi(makeStore((_id, entry) => bfFail.push(entry)), truncTrace()), async ({ host }) => {
    await clickAndFlush(host, 'Expand full text')
    const text = host.textContent ?? ''
    assert.equal(bfFail.length, 0)
    assert.ok(/Failed to fetch full text: 服务暂不可用/.test(text) && /still the server preview, not the full output/.test(text) && /预览第 10 行/.test(text) && findButton(host, 'Retry fetch'))
    await clickAndFlush(host, 'Raw data')
    assert.equal(findButton(host, 'Copy raw output')?.disabled, true)
    fail = false
    await clickAndFlush(host, 'Retry fetch')
    assert.equal(bfFail.length, 1)
    assert.equal(calls.length, 2)
  }), { fallback: jsonOk({ error: { code: 'http_500' } }, 500) })

  // 3. Mismatched entry id rejected
  const bfBad: ConversationEntry[] = []
  await withFetchJson({ '/api/conversations/1/entries/42': { id: '43', kind: 'pi.tool-result', model: [] } }, () =>
    withMountedRoot(bodyUi(makeStore((_id, entry) => bfBad.push(entry)), truncTrace()), async ({ host }) => {
      await clickAndFlush(host, 'Expand full text')
      assert.ok(bfBad.length === 0 && /shape or id mismatching the request/.test(host.textContent ?? ''))
    }))

  // 4. Canonical leading-zero entry id accepted
  const bfCanon: ConversationEntry[] = []
  await withFetchJson({ '/api/conversations/1/entries/42': { id: '42', kind: 'pi.tool-result', model: FULL_ENTRY.model } }, () =>
    withMountedRoot(bodyUi(makeStore((_id, entry) => bfCanon.push(entry)), truncTrace({ resultEntryId: '042' })), async ({ host }) => {
      await clickAndFlush(host, 'Expand full text')
      assert.ok(bfCanon.length === 1 && !/与请求不一致/.test(host.textContent ?? ''))
    }))
})
