import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { act, createElement as e } from 'react'
import { afterEach, test, vi } from 'vitest'
import type { ConversationDetail, ConversationEntry } from '@helmx/protocol'
import { deferred, makeConversation, makeTestStore } from './helpers/fixtures.js'
import { actClick, resetHappyDom, waitForCondition } from './helpers/dom-harness.js'
import { withStoreRoot } from './helpers/host-store.js'
import { assistantEntry, humanEntry, toolCall, toolRes } from './helpers/timeline-entries.js'
import { AssistantFixture } from './helpers/timeline-fixture.js'
import { conversationsApi } from '../src/lib/api.js'
import { containsProcessEntry, entryAnchorId } from '../src/conversation/timeline-entries.js'
import { buildTimelineItems, type AssistantTurn } from '../src/conversation/timeline-model.js'
import { presentAssistantTurn, summarizeProcess } from '../src/conversation/turn-presentation.js'
import { extractTurnTouchedFiles } from '../src/conversation/turn-touched-files.js'

afterEach(() => { vi.restoreAllMocks(); resetHappyDom() })

const conversation = makeConversation(45, { status: 'idle', cwd: '/repo' })
const summary = (id: number, throughEntryId: number): ConversationEntry => ({
  id, kind: 'helmx.process', data: { throughEntryId, toolCount: 2, thinkingCount: 1, startedAt: 1000, endedAt: 4000 },
})
const note = (id: number, text: string) => assistantEntry(id, [{ type: 'text', text }])
const narration = (id: number, text: string): ConversationEntry => ({ id, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'toolUse', content: [{ type: 'text', text }] }] })
const page = (entries: ConversationEntry[], nextCursor?: string, newerCursor?: string): ConversationDetail =>
  ({ ...conversation, entries, nextCursor, newerCursor })
const dialogue = [humanEntry(1, 'request'), summary(2, 10), assistantEntry(11, [toolCall('card', 'chart', {})]),
  toolRes(12, 'card', 'chart'), summary(13, 100), note(101, 'Full answer')]
function assemble(entries = dialogue) {
  const items = buildTimelineItems(entries, { toolViews: [
    { pluginId: 'ext:demo', spec: { id: 'chart', placement: 'answer', toolNames: ['chart'] } },
    { pluginId: 'ext:demo', spec: { id: 'work', title: 'Run job', toolNames: ['job'] } },
  ] })
  const turn = items.find(item => item.kind === 'assistant')!
  return { items, turn }
}
const render = (processEntryId?: number, turn: AssistantTurn = assemble().turn) =>
  e(AssistantFixture, { turn, processEntryId, conversation, onForkFromHere: async () => {} })
const toggle = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('[data-process-toggle]')!
const button = (host: Element, text: string) => [...host.querySelectorAll('button')].find(item => item.textContent === text)!

test('稀疏过程与常显卡片、文件和回答同轮，锚点包含区间两端且不枚举条目', () => {
  const { items, turn } = assemble([...dialogue, assistantEntry(102, [toolCall('save', 'write', { path: '/repo/x.ts', content: 'x' })]),
    toolRes(103, 'save', 'write'), summary(104, 10_000_000)])
  const view = presentAssistantTurn(turn)
  assert.deepEqual(view.answer.map(record => record.key), ['tool:card', 'text:0'])
  assert.equal(view.copyText, 'Full answer')
  assert.deepEqual(extractTurnTouchedFiles(turn, { conversationId: 45, conversationCwd: '/repo' }).map(f => f.path), ['x.ts'])
  assert.equal(summarizeProcess(view.process).toolCount, 7)
  assert.deepEqual([turn.startedAt, turn.settledAt, turn.durationMs], [1000, 4000, 3000])
  assert.ok(turn.entryIds.length < 20)
  for (const id of [2, 9, 10, 13, 56, 100, 104, 100_000, 10_000_000]) {
    assert.ok(containsProcessEntry(turn, id))
    assert.equal(entryAnchorId(items, id), '2')
  }
  for (const id of [0, 1, 10.5, 11, 12, 101, 10_000_001]) assert.ok(!containsProcessEntry(turn, id))
  assert.throws(() => assemble([summary(3, 2)]), /Invalid process/)
})

test('正文超限时可直接展开完整回答，原始记录中的思考仍留在过程里', async () => {
  const { turn } = assemble([assistantEntry(5, [{ type: 'text', text: 'Preview…', truncated: true }])])
  vi.spyOn(conversationsApi, 'getEntry').mockResolvedValue(assistantEntry(5, [
    { type: 'thinking', thinking: 'internal note' }, { type: 'text', text: 'Complete answer.' },
  ]))
  await withStoreRoot(makeTestStore(), render(undefined, turn), async ({ host }) => {
    await actClick(button(host, 'Show full message'))
    assert.match(host.textContent ?? '', /Complete answer/)
    assert.doesNotMatch(host.textContent ?? '', /Preview|internal note|Show full message/)
  })
})

test('同一记录内的思考、变更摘要、卡片和正式回答只展示一次', async () => {
  const raw = [assistantEntry(2, [toolCall('file', 'write', { path: '/repo/demo.md' }), toolCall('c', 'chart', {})]),
    toolRes(3, 'file', 'write'), toolRes(4, 'c', 'chart'),
    assistantEntry(5, [{ type: 'thinking', thinking: 'example thought' }, { type: 'text', text: 'Done.' }])]
  const entries = [{ ...raw[0]!, process: { throughEntryId: 5, toolCount: 1, thinkingCount: 1 } }, raw[1]!, raw[2]!, note(5, 'Done.')]
  const { turn } = assemble(entries)
  const view = presentAssistantTurn(turn)
  assert.deepEqual(view.answer.map(b => b.kind), ['tool', 'text'])
  assert.equal(summarizeProcess(view.process).toolCount, 1)
  const get = vi.spyOn(conversationsApi, 'getDetail').mockResolvedValue(page(raw))
  await withStoreRoot(makeTestStore(), render(undefined, turn), async ({ host }) => {
    assert.equal(get.mock.calls.length, 0)
    await actClick(toggle(host))
    const body = host.querySelector<HTMLElement>('.msg-ai-process-body')!
    assert.equal(body.querySelectorAll('[data-activity="tool"]').length, 1)
    assert.equal(body.querySelectorAll('[data-activity="thinking"]').length, 1)
    assert.ok(!body.textContent?.includes('Done.'))
    assert.equal(host.querySelectorAll('[data-answer-block="tool:c"]').length, 1)
  })
})

test('历史文件弹窗按需读取原会话的编辑结果，按顺序显示并取消已离开的文件请求', async () => {
  const path = '/linked/changed.ts'
  const editResult = (id: number, callId: string, path: string, text?: string, truncated = false) => toolRes(id, callId, 'edit', {
    details: { path, nodeId: 'local', replaced: true, diff: {
      addedLines: 1, removedLines: 0, firstChangedLine: 1, truncated,
      rows: text === undefined ? [] : [{ kind: 'add', newLine: 1, text }],
    } },
  })
  const receipt = (id: number, callId: string) => {
    const entry = editResult(id, callId, path, undefined, true)
    return { ...entry, model: [{ ...entry.model![0] as object, truncated: true }] }
  }
  const { turn } = assemble([
    assistantEntry(2, [toolCall('first', 'edit', { path })]), receipt(3, 'first'),
    assistantEntry(4, [toolCall('second', 'edit', { path })]), receipt(5, 'second'),
    assistantEntry(6, [toolCall('limited', 'edit', { path: 'limited.ts' })]), editResult(7, 'limited', 'limited.ts', undefined, true),
    note(8, 'Finished.'),
  ])
  const first = editResult(3, 'first', path, 'first historical change')
  const second = editResult(5, 'second', path, 'second historical change', true)
  const late = deferred<ConversationEntry>()
  const get = vi.spyOn(conversationsApi, 'getEntry').mockResolvedValueOnce(editResult(3, 'other', path, 'unrelated change'))
    .mockImplementationOnce(() => late.promise).mockResolvedValueOnce(first).mockResolvedValueOnce(first).mockResolvedValueOnce(second)
  const linked = makeConversation(46, { parentConversationId: conversation.id, cwd: '/linked' })
  const store = makeTestStore({ conversations: [conversation, linked] })

  await withStoreRoot(store, render(undefined, turn), async ({ host }) => {
    const viewer = () => document.querySelector<HTMLElement>('.turn-touched-viewer-detail')!
    const dialog = () => document.querySelector<HTMLElement>('.turn-touched-viewer-modal')!
    const chips = host.querySelectorAll<HTMLButtonElement>('.turn-touched-file-chip')
    assert.equal(chips.length, 2)
    assert.equal(get.mock.calls.length, 0)
    await actClick(chips[0]!)
    await waitForCondition(() => Boolean(button(viewer(), 'Retry')))
    assert.equal(viewer().querySelector('.turn-touched-viewer-detail-path')?.textContent, 'changed.ts')
    assert.deepEqual(get.mock.calls.map(([id, entryId]) => [id, entryId]), [[45, 3], [45, 5]])
    assert.match(viewer().textContent!, /Loading preview/)
    assert.match(viewer().textContent!, /No matching edit result/)
    assert.doesNotMatch(viewer().textContent!, /unrelated change|Some diff content was omitted/)
    await actClick(button(viewer(), 'Retry'))
    await waitForCondition(() => viewer().textContent!.includes('first historical change'))

    await actClick(dialog().querySelector('button[aria-label="Next file"]'))
    assert.equal(get.mock.calls[1]![2]?.signal?.aborted, true)
    await act(async () => { late.resolve(second) })
    assert.match(viewer().textContent!, /limited\.ts.*Some diff content was omitted/s)
    assert.doesNotMatch(viewer().textContent!, /historical change/)
    assert.equal(get.mock.calls.length, 3)

    await actClick(dialog().querySelector('button[aria-label="Previous file"]'))
    await waitForCondition(() => viewer().textContent!.includes('second historical change'))
    const steps = [...viewer().querySelectorAll('.turn-touched-diff-step')].map(step => step.textContent!)
    assert.match(steps[0]!, /first historical change/)
    assert.doesNotMatch(steps[0]!, /Some diff content was omitted/)
    assert.match(steps[1]!, /second historical change.*Some diff content was omitted/s)
    assert.equal(get.mock.calls.length, 5)

    await act(async () => store.actions.setActiveModal({ kind: 'workspace-file', conversationId: 46, path: 'changed.ts' }))
    assert.ok(dialog() === null)
    await act(async () => store.actions.setActiveModal(null))
    assert.match(viewer().textContent!, /first historical change.*second historical change/s)
    assert.equal(get.mock.calls.length, 5)
  })
})

test('在过程页展开完整输出只回填当前页，收起后释放全文', async () => {
  const full = toolRes(100, 'call', 'bash', { text: 'the complete output' })
  const preview = { ...full, model: [{ ...full.model![0] as object, content: 'preview', truncated: true, totalChars: 1000 }] }
  vi.spyOn(conversationsApi, 'getDetail').mockResolvedValue(page([
    assistantEntry(99, [toolCall('call', 'bash', { command: 'echo' })]), preview,
  ]))
  vi.spyOn(conversationsApi, 'getEntry').mockResolvedValue(full)
  const store = makeTestStore()
  await withStoreRoot(store, render(), async ({ host }) => {
    await actClick(toggle(host))
    const open = () => actClick(host.querySelector('[data-activity="tool"] button'))
    await open()
    const detail = () => document.querySelector('.helmx-timeline-detail')!
    await actClick(button(detail(), 'Expand full text'))
    assert.match(detail().textContent ?? '', /the complete output/)
    await actClick(detail().querySelector('[aria-label="Close"]'))
    await actClick(toggle(host))
    await actClick(toggle(host))
    await open()
    assert.doesNotMatch(detail().textContent ?? '', /the complete output/)
    assert.ok(button(detail(), 'Expand full text'))
    assert.ok(!store.getConversationDetail(45))
  })
})

test('只加载最新区间，详情翻页合并调用和回执，跨区间保留卡片，收起释放页面', async () => {
  const get = vi.spyOn(conversationsApi, 'getDetail')
    .mockResolvedValueOnce(page([toolRes(100, 'j', 'job', { text: 'job output' })], 'before'))
    .mockResolvedValueOnce(page([assistantEntry(13, [{ type: 'thinking', thinking: 'job reasoning' }, toolCall('j', 'job', { name: 'job input' })])], undefined, 'after'))
    .mockResolvedValueOnce(page([narration(10, 'Earlier note')]))
  await withStoreRoot(makeTestStore(), render(), async ({ host }) => {
    const card = host.querySelector('[data-answer-block="tool:card"]')!
    const body = host.querySelector<HTMLElement>('.msg-ai-process-body')!
    assert.ok(card && host.textContent?.includes('Full answer') && body.hidden && !body.textContent)
    assert.match(toggle(host).textContent ?? '', /Calls · 4.*Thoughts · 2/)
    assert.equal(get.mock.calls.length, 0)
    await actClick(toggle(host))
    assert.equal(get.mock.calls.length, 1)
    assert.deepEqual(get.mock.calls[0], [45, { view: 'process', fromEntryId: 13, throughEntryId: 100, cursor: undefined,
      aroundEntryId: undefined, limit: 24, signal: get.mock.calls[0]![1]?.signal }])
    assert.match(body.textContent ?? '', /Run job/)
    await actClick(body.querySelector('[data-activity="tool"] button'))
    const detail = document.querySelector('.helmx-timeline-detail')!
    assert.match(detail.textContent ?? '', /job output/)
    await actClick(button(detail, 'Load earlier steps'))
    assert.equal(get.mock.calls[1]?.[1]?.cursor, 'before')
    assert.ok(detail.isConnected && detail.textContent?.includes('job input'))
    assert.equal(body.querySelectorAll('[data-activity="tool"]').length, 1)
    await actClick(detail.querySelector('[aria-label="Previous step"]'))
    assert.match(detail.textContent ?? '', /job reasoning/)
    await actClick(detail.querySelector('[aria-label="Close"]'))
    await actClick(button(body, 'Load earlier steps'))
    assert.match(body.textContent ?? '', /Earlier note.*Run job/)
    assert.equal(get.mock.calls.length, 3)
    assert.ok(card.isConnected)
    await actClick(toggle(host))
    assert.ok(body.hidden && !body.textContent && card.isConnected)
  })
})

test('定位自动展开，局部失败保留当前页，双向分页按相反方向淘汰最远一页', async () => {
  const get = vi.spyOn(conversationsApi, 'getDetail')
    .mockResolvedValueOnce(page([narration(60, 'target')], '50', '70'))
    .mockRejectedValueOnce(new Error('temporary error'))
    .mockResolvedValueOnce(page([narration(50, 'previous')], '40', '60'))
    .mockResolvedValueOnce(page([narration(70, 'following')], '60', '80'))
    .mockResolvedValueOnce(page([narration(80, 'latest')], '70'))
    .mockResolvedValueOnce(page([narration(50, 'previous')], '40', '60'))
  await withStoreRoot(makeTestStore(), render(60), async ({ host, rerender }) => {
    const body = host.querySelector<HTMLElement>('.msg-ai-process-body')!
    assert.ok(!body.hidden && body.querySelector('[data-process-entry-id="60"]')?.textContent === 'target')
    assert.equal(get.mock.calls[0]?.[1]?.aroundEntryId, 60)
    await rerender(render())
    await actClick(button(body, 'Load earlier steps'))
    assert.match(body.textContent ?? '', /temporary error.*target/)
    await actClick(button(body, 'Retry'))
    await actClick(button(body, 'Load newer steps'))
    await actClick(button(body, 'Load newer steps'))
    assert.match(body.textContent ?? '', /target.*following.*latest/)
    assert.doesNotMatch(body.textContent ?? '', /previous/)
    await actClick(button(body, 'Load earlier steps'))
    assert.doesNotMatch(body.textContent ?? '', /latest/)
    assert.deepEqual(get.mock.calls.map(([, options]) => options?.cursor), [undefined, '50', '50', '70', '80', '50'])
  })
})

test('定位切换和收起中止请求，迟到响应不复活，跨会话页面被拒绝', async () => {
  const old = deferred<ConversationDetail>(), pending = deferred<ConversationDetail>()
  const get = vi.spyOn(conversationsApi, 'getDetail').mockReturnValueOnce(old.promise)
    .mockResolvedValueOnce({ ...page([narration(8, 'wrong conversation')]), id: 77 })
    .mockResolvedValueOnce(page([narration(8, 'correct note')]))
    .mockReturnValueOnce(pending.promise)
  await withStoreRoot(makeTestStore(), render(60), async ({ host, rerender }) => {
    await rerender(render(8))
    assert.ok(get.mock.calls[0]?.[1]?.signal?.aborted)
    assert.ok(!host.textContent?.includes('wrong conversation') && host.querySelector('[role=alert]'))
    await actClick(button(host, 'Retry'))
    await act(async () => old.resolve(page([narration(60, 'stale note')])))
    assert.match(host.textContent ?? '', /correct note/)
    assert.doesNotMatch(host.textContent ?? '', /stale note/)
    await rerender(render(75))
    await actClick(toggle(host))
    assert.ok(get.mock.calls[3]?.[1]?.signal?.aborted)
    await act(async () => pending.resolve(page([narration(75, 'late note')])))
    assert.doesNotMatch(host.textContent ?? '', /late note|correct note/)
  })
})

test('收起的过程只为实际预览行占位，摘要替换实时记录后按需展开完整过程', async () => {
  const calls = Array.from({ length: 7 }, (_, i) => toolCall(`call${i}`, 'read', { path: `${i}.ts` }))
  const raw = [assistantEntry(2, [{ type: 'thinking', thinking: 'plan' }, { type: 'text', text: 'Checking' }, ...calls]),
    ...calls.map(({ id, name }, i) => toolRes(3 + i, id, name))]
  const finalNote = narration(10, 'Finishing')
  const get = vi.spyOn(conversationsApi, 'getDetail').mockResolvedValue(page([...raw, finalNote]))
  const live = (entries: ConversationEntry[]) => render(undefined, buildTimelineItems(entries, { working: true }).find(item => item.kind === 'assistant')!)
  const range = (throughEntryId: number): ConversationEntry => ({ id: 2, kind: 'helmx.process', data: { throughEntryId, toolCount: 7, thinkingCount: 1 } })
  await withStoreRoot(makeTestStore(), live(raw), async ({ host, rerender }) => {
    const feed = () => host.querySelector<HTMLElement>('.conv-activity-feed')
    const header = toggle(host)
    assert.equal(feed()?.childElementCount, 4)
    assert.equal(feed()?.style.blockSize, '4lh')
    const answer = note(11, 'Done')
    await rerender(live([range(9), finalNote, answer]))
    assert.equal(feed()?.childElementCount, 1)
    assert.equal(feed()?.style.blockSize, '1lh')
    const anchor = host.querySelector<HTMLElement>('[data-answer-block]')!
    const key = anchor.dataset.answerBlock
    assert.ok(key)
    await rerender(render(undefined, assemble([range(10), answer]).turn))
    assert.ok(host.querySelector('[data-answer-block]') === anchor)
    assert.equal(anchor.dataset.answerBlock, key)
    assert.ok(toggle(host) === header && !feed())
    assert.match(header.textContent ?? '', /Calls · 7.*Thoughts · 1/)
    assert.equal(get.mock.calls.length, 0)
    await actClick(header)
    const body = host.querySelector<HTMLElement>('.msg-ai-process-body')!
    assert.ok(!body.hidden && body.textContent?.includes('Checking'))
    assert.equal(body.querySelectorAll('[data-activity="tool"]').length, 7)
    assert.equal(body.querySelectorAll('[data-activity="thinking"]').length, 1)
    await actClick(header)
    assert.ok(body.hidden && !feed())
    assert.equal(host.querySelector('[data-answer-block]')?.textContent, 'Done')
  })
})

test('实时步骤并入摘要时保留打开状态，区间增长不重启在途分页，卸载中止读取', async () => {
  const pending = deferred<ConversationDetail>(), earlier = deferred<ConversationDetail>()
  const get = vi.spyOn(conversationsApi, 'getDetail').mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(page([narration(20, 'existing'), narration(21, 'appended')], 'before'))
    .mockReturnValueOnce(earlier.promise)
  const live = (end: number) => {
    const items = buildTimelineItems([humanEntry(1, 'request'), summary(2, end)], { working: true,
      live: { conversationId: 45, text: '', updatedAt: 1000, tools: [{ callId: 'cmd', toolName: 'bash', input: { command: 'pnpm build' }, status: 'running' }] } })
    return render(undefined, items.find(item => item.kind === 'assistant')!)
  }
  await withStoreRoot(makeTestStore(), live(20), async ({ host, rerender }) => {
    const height = () => host.querySelector<HTMLElement>('.conv-activity-feed')?.style.blockSize
    assert.equal(height(), '1lh')
    assert.match(host.textContent ?? '', /pnpm build/)
    await actClick(toggle(host))
    await rerender(live(21))
    assert.ok(!get.mock.calls[0]?.[1]?.signal?.aborted && get.mock.calls.length === 1)
    await act(async () => pending.resolve(page([narration(20, 'existing')], 'older')))
    const settled = render(undefined, assemble([summary(2, 21), note(22, 'finished')]).turn)
    await rerender(settled)
    assert.equal(toggle(host).getAttribute('aria-expanded'), 'true')
    await actClick(button(host, 'Load newer steps'))
    assert.equal(get.mock.calls[1]?.[1]?.aroundEntryId, 20)
    assert.match(host.textContent ?? '', /existingappended/)
    await actClick(toggle(host))
    assert.equal(height(), undefined)
    await actClick(toggle(host))
  })
  assert.ok(get.mock.calls[2]?.[1]?.signal?.aborted)
})
