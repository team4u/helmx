/**
 * 宿主内置工具展开体与 TraceRow / StepGroup / ConversationTimeline 端到端回归（happy-dom）。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationEntry, ConversationLive, ToolDetailProps, ToolViewProps } from '@helmx/protocol'
import type { FoldableStep, ToolTrace } from '../src/conversation/timeline-model.js'
import { resetServerClock } from '../src/lib/server-clock.js'
import {
  actClick,
  actKey,
  buttonByText,
  ensureHappyDom,
  flushMacrotask,
  mockMatchMedia,
  waitForCondition,
  withMockClipboard,
  withMountedRoot,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
import { actHover } from './helpers/dom-interactions.js'
import { makeConversation, makePlugin, makeTestStore, stubStoreActions } from './helpers/fixtures.js'
import { readHostStyles } from './helpers/host-styles.js'
import { withFetchStub } from './helpers/fetch-stub.js'

const e = React.createElement
ensureHappyDom()

const { HostStoreProviders, withStoreRoot } = await import('./helpers/host-store.js')
const { resetPluginClientCache, seedPluginClientModule } = await import('../src/lib/plugin-client.js')
const { useTimelineToolCalls } = await import('@helmx/plugin-client')
const { StatusLight, TimelineRow, TimelineRowAction } = await import('@helmx/ui')
const { TimelineFixture: ConversationTimeline } = await import('./helpers/timeline-fixture.js')
const { ToolExpandedBody } = await import('../src/conversation/ToolExpandedBody.js')
const { TraceRow, StepGroup } = await import('../src/conversation/TimelineRows.js')
const { ConversationActivityLine } = await import('../src/conversation/ConversationActivityLine.js')
const { AssistantTurnView } = await import('../src/conversation/AssistantTurn.js')
const { useTurnTouchedFiles } = await import('../src/conversation/turn-touched-files-context.js')
const { bashBodyData, inputKvEntries } = await import('../src/conversation/tool-body-model.js')

test('未打开会话时，单行动态仍实时显示思考、工具参数、回复和审批', async () => {
  const conversation = makeConversation({ id: 45, status: 'working', doing: 'thinking...' })
  const baseLive: ConversationLive = { conversationId: 45, text: '', tools: [], updatedAt: 100 }
  const read = { callId: 'c1', toolName: 'read', input: { path: '/repo/config.ts' }, status: 'running' as const }
  const activityStore = makeTestStore({ conversations: [conversation] })
  const publish = async (live: ConversationLive) => {
    await act(async () => activityStore.updateLive((state) => ({ ...state, conversationLives: { 45: live } })))
  }

  await withStoreRoot(activityStore, e(ConversationActivityLine, { conversationId: 45, status: 'working' }), async ({ container }) => {
    const line = () => container.querySelector('.conv-activity-line')!
    const body = () => line().querySelector('.conv-activity-text')?.textContent
    assert.equal(line().querySelector('[role=status]')?.textContent, 'Generating')
    await publish({ ...baseLive, thinking: 'First pass\nCheck the config' })
    assert.equal(body(), 'Check the config')
    await publish({ ...baseLive, thinking: 'First pass\nCheck the config', tools: [read] })
    assert.equal(line().querySelector('.conv-activity-label')?.textContent, 'read')
    assert.equal(body(), '/repo/config.ts')
    await publish({ ...baseLive, tools: [{ ...read, status: 'done' }, { callId: 'c2', toolName: 'bash', input: { command: 'pnpm typecheck' }, status: 'running' }] })
    assert.equal(line().querySelector('.conv-activity-label')?.textContent, 'bash')
    assert.equal(body(), 'pnpm typecheck')
    assert.equal(activityStore.getConversationDetail(45), undefined)
    await publish({ ...baseLive, text: 'Config verified.', thinking: 'First pass', tools: [{ ...read, status: 'done' }], generation: { taskId: 1, attempt: 1, message: { content: [{ type: 'thinking', thinking: 'First pass' }, { type: 'text', text: 'Config verified.' }] } } })
    assert.equal(line().querySelector('[role=status]')?.textContent, 'Generating')
    assert.equal(body(), 'Config verified.')

    await act(async () => activityStore.updateLive((state) => ({ ...state, pendingAsks: [{ id: 'approve', conversationId: 45, title: 'Confirm deploy', kind: 'approval', inputSchema: { type: 'object', additionalProperties: false }, initialValues: {}, status: 'pending', createdAt: 1 }] })))
    assert.equal(line().querySelector('[role=status]')?.textContent, 'Waiting for approval')
    assert.equal(body(), 'Confirm deploy')
    assert.ok(line().querySelector('button') === null)
  })
  activityStore.dispose()
})

const modalCalls: Array<{ kind: string; artifactId?: string }> = []
const store = makeTestStore({
  actionOverrides: {
    setActiveModal: (m) => { if (m) modalCalls.push({ kind: m.kind, artifactId: 'artifactId' in m ? m.artifactId : undefined }) },
    openArtifactPreview: (o) => { modalCalls.push({ kind: 'artifact-preview', artifactId: o.artifactId }) },
    openFilePreview: () => { modalCalls.push({ kind: 'workspace-file' }) },
  },
})

const bodyUi = (tool: ToolTrace) => e(HostStoreProviders, { value: store }, e(ToolExpandedBody, { tool, conversationId: 1 }))
const rowUi = (tool: ToolTrace) => e(HostStoreProviders, { value: store }, e(TraceRow, { tool, conversationId: 1 }))
const stepGroupUi = (steps: FoldableStep[], active = false) => e(HostStoreProviders, { value: store }, e(StepGroup, { steps, active, conversationId: 1 }))
const findDetail = () => document.querySelector<HTMLElement>('.helmx-timeline-detail[role="dialog"]')
const closeDetail = () => actClick(findDetail()?.querySelector('button[aria-label="Close"]'))
const trace = (overrides: Partial<ToolTrace> = {}): ToolTrace => ({ key: 't1', toolName: 'bash', status: 'done', isError: false, ...overrides })
const preLineCount = (host: HTMLElement, sel: string) => host.querySelector(sel)?.textContent?.split('\n').length ?? 0
const ariaNameParts = (el: HTMLElement) => (el.getAttribute('aria-labelledby') ?? '').split(' ').map((id) => document.getElementById(id)?.textContent ?? '')

const validEditMeta = (rows: unknown[] = [], truncated = false): Record<string, unknown> => ({
  path: '/abs/x.ts',
  nodeId: 'local',
  replaced: true,
  diff: {
    rows,
    addedLines: rows.filter((r) => (r as { kind?: string }).kind === 'add').length,
    removedLines: rows.filter((r) => (r as { kind?: string }).kind === 'remove').length,
    firstChangedLine: 1,
    truncated,
  },
})

async function withHostStyles<T>(el: React.ReactElement, fn: (m: MountedDomRoot) => Promise<T>): Promise<T> {
  const style = document.createElement('style')
  style.textContent = readHostStyles()
  document.head.appendChild(style)
  try { return await withMountedRoot(el, fn) } finally { style.remove() }
}

const SUMMARY_BTN_SEL = '.trace-group > .helmx-timeline-row-container .helmx-timeline-row button.helmx-timeline-row-body'

test('edit：pending/batch、applied diff+word highlight、artifact 入口、服务端截断与展开折叠', async () => {
  const baseInput = { path: '/a.ts', oldText: 'const a = 1\nrest', newText: 'const a = 2\nrest' }
  await withMountedRoot(bodyUi(trace({ toolName: 'edit', status: 'running', input: baseInput })), async ({ host, rerender }) => {
    assert.match(host.textContent ?? '', /Pending change hunks/)
    assert.equal(host.querySelectorAll('.trace-diff-num').length, 0)
    assert.ok(host.querySelector('.trace-diff-pending') && host.textContent?.includes('−') && host.textContent?.includes('+'))

    // batch edits
    await rerender(bodyUi(trace({ toolName: 'edit', status: 'running', input: { path: '/batch.ts', edits: [{ oldText: 'const a = 1', newText: 'const a = 2' }, { oldText: 'const b = 10', newText: 'const b = 20' }] } })))
    assert.match(host.textContent ?? '', /Pending change hunks/)
    assert.match(host.textContent ?? '', /const b = 20/)

    await rerender(bodyUi(trace({ toolName: 'edit', status: 'running', input: { path: '/batch.ts', edits: [
      { after: 3, text: 'const name = 1' }, { start: 11, end: 15, newText: '' }, { oldText: 'first', newText: 'second' },
    ] } })))
    assert.match(host.textContent ?? '', /Insert after line 3/)
    assert.match(host.textContent ?? '', /Delete lines 11–15/)
    assert.match(host.textContent ?? '', /first → second/)
    assert.ok(host.querySelector('.trace-diff') === null)

    // applied diff + word-level highlight + artifact button
    modalCalls.length = 0
    await rerender(bodyUi(trace({
      toolName: 'edit', status: 'done', input: { path: '/a.ts', oldText: 'const a = 1', newText: 'const a = 2', artifact: true },
      presentationMeta: {
        ...validEditMeta([
          { kind: 'context', oldLine: 9, newLine: 9, text: 'function f() {' },
          { kind: 'remove', oldLine: 10, text: '  const a = 1' },
          { kind: 'add', newLine: 10, text: '  const a = 2' },
          { kind: 'context', oldLine: 11, newLine: 11, text: '}' },
        ]),
        artifactId: 'art-edit-1',
      },
      artifactRef: 'art-edit-1',
    })))
    assert.match(host.textContent ?? '', /Applied diff/)
    assert.match(host.textContent ?? '', /\/abs\/x\.ts/)
    assert.ok([...host.querySelectorAll('.trace-diff-num')].map((n) => n.textContent).includes('10'))
    assert.ok(host.querySelector('.trace-diff-row-remove') && host.querySelector('.trace-diff-row-add') && host.querySelector('.trace-diff-row-context'))
    assert.ok(host.querySelector('.trace-diff-pending') === null && host.querySelector('.callout-error') === null)
    assert.ok(host.querySelector('.trace-diff-word-remove') && host.querySelector('.trace-diff-content .trace-diff-word-add')?.textContent?.includes('2'))
    assert.equal(host.querySelector('.trace-diff-row-remove .trace-diff-content')?.textContent, '−  const a = 1')
    assert.equal(host.querySelector('.trace-diff-row-add .trace-diff-content')?.textContent, '+  const a = 2')

    // explicit noop (replaced: false): no diff block, honest "file untouched" note, artifact entry kept
    await rerender(bodyUi(trace({
      toolName: 'edit', status: 'done', input: { path: '/a.ts', oldText: 'same', newText: 'same', artifact: true },
      presentationMeta: { path: '/abs/x.ts', nodeId: 'local', replaced: false, diff: { rows: [], addedLines: 0, removedLines: 0, truncated: false }, artifactId: 'art-edit-1' },
      artifactRef: 'art-edit-1',
    })))
    assert.match(host.textContent ?? '', /No changes \(file untouched\)/)
    assert.match(host.textContent ?? '', /nothing was written/)
    assert.ok(host.querySelector('.trace-diff') === null && host.querySelector('.callout-error') === null)

    const artBtn = buttonByText(host, /^Open full artifact$/)
    assert.equal(artBtn.title, 'art-edit-1')
    assert.equal(artBtn.classList.contains('btn-inline'), true)
    await actClick(artBtn)
    assert.deepEqual(modalCalls[0], { kind: 'artifact-preview', artifactId: 'art-edit-1' })

    // server truncation + expand/collapse
    const rows = Array.from({ length: 40 }, (_, i) => i % 2 === 0 ? { kind: 'remove', oldLine: i + 1, text: `old ${i}` } : { kind: 'add', newLine: i, text: `new ${i}` })
    await rerender(bodyUi(trace({ toolName: 'edit', input: { path: '/a.ts', oldText: 'x', newText: 'y' }, presentationMeta: validEditMeta(rows, true) })))
    assert.match(host.textContent ?? '', /cannot be recovered by expanding/)
    assert.equal(host.querySelectorAll('.trace-diff-row').length, 32)
    await actClick(buttonByText(host, 'Expand remaining'))
    assert.equal(host.querySelectorAll('.trace-diff-row').length, 40)
    const collapse = host.querySelector<HTMLButtonElement>('.trace-diff-more')!
    assert.match(collapse.textContent ?? '', /Collapse/)
    await actClick(collapse)
    assert.equal(host.querySelectorAll('.trace-diff-row').length, 32)
  })
})

test('edit：failure / 非法元数据 / unknown / 超预算大输入均诚实降级', async () => {
  await withMountedRoot(bodyUi(trace({
    toolName: 'edit', status: 'error', isError: true, input: { path: '/a.ts', oldText: 'x', newText: 'y' },
    resultText: 'edit_failed: oldText 在 /a.ts 中出现 2 次（需唯一匹配）',
    presentationMeta: validEditMeta([{ kind: 'add', newLine: 1, text: '伪造' }]),
  })), async ({ host, rerender }) => {
    assert.match(host.textContent ?? '', /edit_failed: oldText 在 \/a\.ts 中出现 2 次/)
    assert.match(host.textContent ?? '', /Requested change hunks \(execution failed; file state undetermined\)/)
    assert.doesNotMatch(host.textContent ?? '', /Applied diff/)
    assert.ok(host.querySelector('.trace-diff-num') === null && host.textContent?.includes('/a.ts'))

    // missing/invalid meta -> explicit diagnostic + raw expanded
    await rerender(bodyUi(trace({
      toolName: 'edit', input: { path: '/a.ts', oldText: 'x', newText: 'y' },
      presentationMeta: { path: '/a.ts', nodeId: 'local', replaced: true }, resultText: 'edit_ok: /a.ts（节点 local）',
    })))
    assert.match(host.textContent ?? '', /missing or invalid/)
    assert.ok(host.querySelector('.trace-diff') === null)
    assert.equal(host.querySelector('.trace-raw .btn-inline')?.getAttribute('aria-expanded'), 'true')
    assert.match(host.textContent ?? '', /"oldText": "x"/)
    assert.match(host.textContent ?? '', /edit_ok: \/a\.ts/)

    // unknown status
    await rerender(bodyUi(trace({ toolName: 'edit', status: 'unknown', input: { path: '/a.ts', oldText: 'x', newText: 'y' } })))
    assert.match(host.textContent ?? '', /Result unknown/)
    assert.doesNotMatch(host.textContent ?? '', /Pending change hunks|Applied diff/)

    // oversized input (fresh key resets raw toggle state)
    await rerender(bodyUi(trace({ key: 't-big', toolName: 'edit', status: 'running', input: { path: '/big.txt', oldText: 'x'.repeat(70_000), newText: 'y' } })))
    assert.match(host.textContent ?? '', /Hunk diff not computed/)
    assert.ok(host.querySelector('.trace-diff') === null)
    const bigRawBtn = host.querySelector<HTMLElement>('.trace-raw .btn-inline')!
    if (bigRawBtn.getAttribute('aria-expanded') !== 'true') await actClick(bigRawBtn)
    assert.match(host.textContent ?? '', /"oldText"/)
  })
})

test('write / read / bash / 通用工具 / 原型属性同名工具展开体行为', async () => {
  await withMockClipboard(async (clip) => {
    // write: preview 12 lines -> expand 20 -> copy -> error -> done bytes
    const content = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n')
    await withMountedRoot(bodyUi(trace({ toolName: 'write', status: 'running', input: { path: '/s/a.ts', content } })), async ({ host, rerender }) => {
      assert.match(host.textContent ?? '', /Pending write/)
      assert.equal(preLineCount(host, '.trace-code-sec pre'), 12)
      const expand = buttonByText(host, 'Expand all')
      assert.match(expand.textContent ?? '', /Expand all \(20 lines\)/)
      await actClick(expand)
      assert.equal(preLineCount(host, '.trace-code-sec pre'), 20)
      await actClick(buttonByText(host, 'Copy source'))
      assert.equal(clip.lastText(), content)

      await rerender(bodyUi(trace({ toolName: 'write', status: 'error', isError: true, input: { path: '/s/a.ts', content: 'x' }, resultText: 'write_failed: node_offline: 节点 n1 离线' })))
      assert.match(host.textContent ?? '', /Write content \(execution failed\)/)
      assert.match(host.textContent ?? '', /write_failed/)
      await rerender(bodyUi(trace({ toolName: 'write', input: { path: '/s/a.ts', content: 'x' }, presentationMeta: { path: '/s/a.ts', nodeId: 'local', bytesWritten: 1024 } })))
      assert.match(host.textContent ?? '', /Write content/)
      assert.match(host.textContent ?? '', /wrote 1\.0 KiB/)

      // read: spill artifact / truncated spill / code / image / unsupported image
      const spillText = 'head line\n…[输出超长，已截断…]\n[Artifact] id=abc-1 path=x（调用工具 read_artifact 获取全文）'
      await rerender(bodyUi(trace({ toolName: 'read', input: { path: 'src/big.log' }, resultText: spillText, presentationMeta: { path: '/abs/src/big.log', nodeId: 'local' }, artifactRef: 'abc-1' })))
      assert.match(host.textContent ?? '', /with artifact references/)
      assert.match(host.textContent ?? '', /Showing a head preview only; full content is saved as an artifact\./)
      assert.ok(host.querySelector('.trace-code-sec') === null)
      modalCalls.length = 0
      const readArt = buttonByText(host, /^Open full artifact$/)
      assert.equal(readArt.title, 'abc-1')
      await actClick(readArt)
      assert.equal(modalCalls[0]?.artifactId, 'abc-1')

      await rerender(bodyUi(trace({ toolName: 'read', input: { path: 'src/big.log' }, resultText: spillText, resultTruncation: { truncated: true, totalLines: 120 }, resultEntryId: 42, presentationMeta: { path: '/abs/src/big.log', nodeId: 'local' }, artifactRef: 'abc-1' })))
      assert.match(host.textContent ?? '', /Output too long; full content saved as an artifact — showing a short preview/)
      assert.doesNotMatch(host.textContent ?? '', /Showing a head preview only/)

      await rerender(bodyUi(trace({ toolName: 'read', input: { path: 'src/x.py' }, resultText: 'print("hi")\n', presentationMeta: { path: '/abs/src/x.py', nodeId: 'local' } })))
      assert.match(host.textContent ?? '', /Read result/)
      assert.equal(preLineCount(host, '.trace-code-sec pre'), 1)

      await rerender(bodyUi(trace({ toolName: 'read', input: { path: 'diagram.png' }, resultText: '[image: image/png]', resultTruncation: { truncated: true, totalChars: 4096, totalLines: 1 }, presentationMeta: { path: '/abs/diagram.png', nodeId: 'local', mimeType: 'image/png' } })))
      assert.match(host.textContent ?? '', /Image attachment/)
      assert.match(host.textContent ?? '', /image\/png/)
      assert.doesNotMatch(host.textContent ?? '', /Expand full text/)
      assert.ok(host.querySelector('.trace-code-sec') === null)

      await rerender(bodyUi(trace({ toolName: 'read', input: { path: 'diagram.png' }, presentationMeta: { path: '/abs/diagram.png', nodeId: 'local', imageUnsupportedByModel: 'text-only-1' } })))
      assert.match(host.textContent ?? '', /text-only-1/)

      // bash: tail 8 lines, expand, copy command, running no output, synthetic empty vs real newline, timeout+cwd
      const output = Array.from({ length: 20 }, (_, i) => `out ${i + 1}`).join('\n')
      await rerender(bodyUi(trace({ toolName: 'bash', input: { command: 'pnpm test --filter @helmx/web' }, resultText: output, presentationMeta: { ok: false, exitCode: 2, timedOut: false } })))
      assert.match(host.querySelector('.trace-cmd-head code')?.textContent ?? '', /pnpm test --filter @helmx\/web/)
      assert.match(host.textContent ?? '', /Exit code 2\(non-zero\)/)
      const outPre = [...host.querySelectorAll('pre')].filter((p) => p.closest('.trace-cmd-head') === null).find((p) => p.textContent?.includes('out 20'))!
      assert.equal(outPre.textContent?.split('\n').length, 8)
      assert.match(host.textContent ?? '', /12 lines collapsed above/)
      assert.ok(host.textContent?.includes('out 20') && !host.textContent?.includes('out 5'))
      await actClick(buttonByText(host, 'Expand all'))
      assert.ok(host.textContent?.includes('out 5'))
      await actClick(host.querySelector('.trace-cmd-head button'))
      assert.equal(clip.lastText(), 'pnpm test --filter @helmx/web')

      await rerender(bodyUi(trace({ toolName: 'bash', status: 'running', input: { command: 'sleep 1' } })))
      assert.match(host.textContent ?? '', /Executing; no output yet/)

      const synthetic = trace({ toolName: 'bash', status: 'error', isError: true, input: { command: 'exit 7' }, resultText: '[exit code 7 (no output)]', presentationMeta: { ok: false, exitCode: 7, timedOut: false, nodeId: 'local', cwd: '/repo' } })
      assert.deepEqual([bashBodyData(synthetic).output, bashBodyData(synthetic).exitCode], [undefined, 7])
      await rerender(bodyUi(synthetic))
      assert.match(host.textContent ?? '', /Exit code 7\(non-zero\)/)
      assert.match(host.textContent ?? '', /\(no output\)/)
      assert.equal(host.querySelectorAll('pre').length, 0)
      assert.equal([...host.querySelectorAll('button')].some((b) => b.textContent?.includes('Copy output')), false)
      await actClick(host.querySelector('.trace-raw .btn-inline'))
      assert.match(host.textContent ?? '', /\[exit code 7 \(no output\)\]/)

      const realNl = trace({ toolName: 'bash', status: 'error', isError: true, input: { command: 'echo x; exit 7' }, resultText: '[exit code 7 (no output)]\n', presentationMeta: { ok: false, exitCode: 7, timedOut: false } })
      assert.equal(bashBodyData(realNl).output, '[exit code 7 (no output)]\n')
      await rerender(bodyUi(realNl))
      assert.ok(host.querySelectorAll('.code-block-pre').length > 0)

      await rerender(bodyUi(trace({ toolName: 'bash', status: 'error', isError: true, input: { command: 'sleep 10' }, resultText: 'timed out output', presentationMeta: { ok: false, exitCode: 124, timedOut: true, cwd: '/repo/app' } })))
      const metaText = host.querySelector('.trace-tool-meta-row')?.textContent ?? ''
      assert.match(metaText, /Exit code 124\(non-zero\)/)
      assert.match(metaText, /Timed out/)
      assert.match(metaText, /Directory: \/repo\/app/)
      assert.ok(host.querySelector('.trace-error-pre') !== null)

      // generic KV + raw expand + prototype-key safety
      await rerender(bodyUi(trace({ toolName: 'gate', input: { question: '是否继续部署？', options: ['继续', '终止'], context: 'step1\nstep2' }, resultText: 'approved', presentationMeta: { decision: '继续' } })))
      assert.ok(host.querySelector('.trace-kv') && host.textContent?.includes('是否继续部署？'))
      const rawBtn = host.querySelector<HTMLElement>('.trace-raw .btn-inline')!
      if (rawBtn.getAttribute('aria-expanded') === 'false') await actClick(rawBtn)
      assert.match(host.textContent ?? '', /"question": "是否继续部署？"/)
      assert.match(host.textContent ?? '', /"decision": "继续"/)
      assert.match(host.textContent ?? '', /approved/)

      for (const toolName of ['toString', 'constructor', '__proto__']) {
        await rerender(bodyUi(trace({ toolName, input: { query: '真实参数' }, resultText: '真实输出' })))
        assert.match(host.textContent ?? '', /真实参数/)
        assert.match(host.textContent ?? '', /真实输出/)
      }
    })
  })
})

function assertRowStructure(host: HTMLElement, expected: { title: string; elapsed: string; summary: string }): void {
  const row = host.querySelector<HTMLElement>('.helmx-timeline-row')!
  const wrapper = row.parentElement!
  assert.ok(wrapper.classList.contains('helmx-timeline-row-container'))
  assert.equal(getComputedStyle(wrapper).containerType, 'inline-size')
  assert.notEqual(getComputedStyle(row).containerType, 'inline-size')
  const body = row.querySelector<HTMLElement>('.helmx-timeline-row-body')!
  assert.deepEqual([...body.children].map((el) => el.classList[0]), ['helmx-timeline-row-leading', 'helmx-timeline-row-content', 'helmx-timeline-row-result'])
  assert.ok(body.querySelector('.helmx-timeline-row-chevron') === null)
  const title = body.querySelector<HTMLElement>('.helmx-timeline-row-title')!
  const summary = body.querySelector<HTMLElement>('.helmx-timeline-row-summary')!
  const trailing = body.querySelector<HTMLElement>('.helmx-timeline-row-result .helmx-timeline-row-trailing')!
  assert.deepEqual([title.textContent, title.getAttribute('title'), summary.textContent, trailing.textContent], [expected.title, null, expected.summary, expected.elapsed])
  assert.ok([...trailing.querySelectorAll('*')].every((el) => el.classList.contains('tabular-nums')))
  const ts = getComputedStyle(title)
  const trs = getComputedStyle(trailing)
  const ss = getComputedStyle(summary)
  assert.equal(ts.flexShrink, '0')
  assert.notEqual(ts.textOverflow, 'ellipsis')
  assert.equal(ts.whiteSpace, 'nowrap')
  assert.equal(trs.flexShrink, '0')
  assert.equal(trs.whiteSpace, 'nowrap')
  assert.equal(ss.textOverflow, 'ellipsis')
  assert.notEqual(ss.flexShrink, '0')
  const btns = [...row.querySelectorAll('button')]
  for (const a of btns) for (const b of btns) assert.ok(a === b || !a.contains(b))
}

test('TraceRow：展开收起、耗时秒表、inline toolView、单行统计、失败手动收起覆盖、ask_user 与结构/样式契约', async () => {
  // 1. expand/collapse + 4-zone structure + unknown status
  await withMountedRoot(rowUi(trace({ toolName: 'bash', status: 'done', durationMs: 120, input: { command: 'ls' }, resultText: 'a\nb' })), async ({ host, rerender }) => {
    const row = host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
    assert.equal(row.tagName, 'BUTTON')
    assert.equal(row.getAttribute('aria-haspopup'), 'dialog')
    assert.deepEqual([...row.children].map((el) => el.classList[0]), ['helmx-timeline-row-leading', 'helmx-timeline-row-content', 'helmx-timeline-row-result'])
    const leading = row.querySelector('.helmx-timeline-row-leading')!
    assert.ok(leading.querySelector('.lucide-check') && !leading.querySelector('.helmx-timeline-row-chevron'))
    assert.equal(row.querySelector('.helmx-timeline-row-trailing')?.textContent, '120ms')

    await actClick(row)
    assert.ok(findDetail()?.classList.contains('helmx-modal-lg') && !host.querySelector('.trace-expanded-body'))
    assert.match(findDetail()?.textContent ?? '', /a\nb/)
    await closeDetail()
    await waitForCondition(() => document.activeElement === row)
    assert.ok(findDetail() === null)

    // running stopwatch / missing startedAt / done duration
    resetServerClock()
    await rerender(rowUi(trace({ status: 'running', startedAt: Date.now() - 120_000 })))
    assert.match(host.querySelector('.helmx-timeline-row-trailing')?.textContent ?? '', /^\d+m\d+s$/)
    assert.ok(host.querySelector('.helmx-timeline-row-trailing .tabular-nums'))
    await rerender(rowUi(trace({ status: 'running' })))
    assert.equal(host.querySelector('.helmx-timeline-row-trailing')?.textContent ?? '', '')
    await rerender(rowUi(trace({ status: 'done', durationMs: 1500 })))
    assert.match(host.querySelector('.helmx-timeline-row-trailing')?.textContent ?? '', /1\.5s/)
    await rerender(rowUi(trace({ toolName: 'bash', status: 'unknown', isError: false })))
    assert.ok(host.querySelector('.helmx-timeline-row-trailing') === null && host.querySelector('.helmx-timeline-row-leading .lucide-circle'))

    // inline tool.view uses the default readable body
    await rerender(rowUi(trace({ toolName: 'subagent', input: { prompt: '保留插件的原始输入' }, resultText: '原始派工结果', toolView: { pluginId: 'builtin:workflow', spec: { id: 'subagent-view', toolNames: ['subagent'] } } })))
    assert.ok(host.querySelector('.trace-toolview'))
    await actClick(host.querySelector('button.helmx-timeline-row-body'))
    assert.ok(findDetail()?.querySelector('.trace-tool-body'))
    assert.match(findDetail()?.textContent ?? '', /保留插件的原始输入/)
    assert.match(findDetail()?.textContent ?? '', /原始派工结果/)
    await closeDetail()

    // single-line stats: write lines / edit +N -N / bash none
    await rerender(rowUi(trace({ toolName: 'write', input: { path: '/a', content: 'a\nb\nc' } })))
    assert.match(host.querySelector('.trace-row-stats')?.textContent ?? '', /3 lines/)
    await rerender(rowUi(trace({ toolName: 'edit', presentationMeta: validEditMeta([{ kind: 'remove', oldLine: 2, text: 'a' }, { kind: 'add', newLine: 2, text: 'b' }, { kind: 'add', newLine: 3, text: 'c' }]) })))
    const stats = host.querySelector('.trace-row-stats')!
    assert.match(stats.textContent ?? '', /\+2/)
    assert.match(stats.textContent ?? '', /−1/)
    assert.match(stats.getAttribute('title') ?? '', /Applied diff/)
    await rerender(rowUi(trace({ toolName: 'bash', input: { command: 'ls' } })))
    assert.ok(host.querySelector('.trace-row-stats') === null)

    // ask_user row contract
    await rerender(rowUi(trace({ toolName: 'ask_user', status: 'done', input: { question: '继续采用方案 A 吗？' }, presentationMeta: { title: '继续采用方案 A 吗？', questionCount: 1, outcome: 'answered' } })))
    const askRow = host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
    assert.deepEqual(ariaNameParts(askRow), ['Question', '继续采用方案 A 吗？', 'Replied'])
    assert.ok(askRow.querySelector('.helmx-timeline-row-status .badge') && !askRow.querySelector('.helmx-timeline-row-status .helmx-timeline-row-chevron'))
  })

  // 2. Failed row: failure is only the left --err × (tooltip + sr label), no Failed badge, neutral summary, manual collapse preserved across running->error, never auto-expanded
  await withHostStyles(rowUi(trace({ key: 'tr-1', toolName: 'bash', status: 'running', input: { command: 'pnpm test' } })), async ({ host, rerender }) => {
    const btn = host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
    await actClick(btn)
    await closeDetail()
    assert.ok(findDetail() === null)
    await rerender(rowUi(trace({ key: 'tr-1', toolName: 'bash', status: 'error', isError: true, durationMs: 250, input: { command: 'pnpm test' }, resultText: 'assertion boom' })))
    const row = btn.closest<HTMLElement>('.helmx-timeline-row')!
    const icon = btn.querySelector<HTMLElement>('.helmx-timeline-row-icon')!
    assert.deepEqual([btn.getAttribute('aria-haspopup'), row.hasAttribute('data-error'), btn.querySelector('.helmx-timeline-row-status'), btn.querySelector('.helmx-timeline-row-trailing')?.textContent, host.querySelector('.trace-expanded-body'), icon.getAttribute('title'), icon.getAttribute('aria-hidden'), icon.querySelector('.lucide-x') !== null], ['dialog', true, null, '250ms', null, 'Failed', 'true', true])
    assert.deepEqual(ariaNameParts(btn), ['bash', 'Failed', 'pnpm test', '250ms'])
    const errProbe = host.appendChild(Object.assign(document.createElement('span'), { style: 'color: var(--err)' }))
    const errRgb = getComputedStyle(errProbe).color
    errProbe.remove()
    // 只有左侧红叉着 --err；摘要保持中性色，不再整行报红
    assert.equal(getComputedStyle(icon).color, errRgb)
    assert.notEqual(getComputedStyle(btn.querySelector('.helmx-timeline-row-summary')!).color, errRgb)
    await actClick(btn)
    assert.match(findDetail()?.textContent ?? '', /assertion boom/)
  })
  await withHostStyles(rowUi(trace({ key: 'tr-2', toolName: 'bash', status: 'error', isError: true, durationMs: 420, input: { command: 'exit 2' }, resultText: 'stderr detail' })), async ({ host }) => {
    const btn = host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
    assert.deepEqual([btn.getAttribute('aria-haspopup'), btn.closest('.helmx-timeline-row')?.hasAttribute('data-error'), btn.querySelector('.helmx-timeline-row-status'), ariaNameParts(btn)], ['dialog', true, null, ['bash', 'Failed', 'exit 2', '420ms']])
    await actClick(btn)
    assert.match(findDetail()?.textContent ?? '', /stderr detail/)
  })
  await withMountedRoot(rowUi(trace({ toolName: 'ask_user', status: 'done', input: { question: '继续吗？' }, presentationMeta: { title: '继续吗？', questionCount: 1, outcome: 'error' } })), async ({ host }) => {
    // ask_user 的 error 结论同样只留红叉：不再出「失败」徽标
    const btn = host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
    assert.deepEqual([btn.closest('.helmx-timeline-row')?.hasAttribute('data-error'), btn.querySelector('.helmx-timeline-row-status'), ariaNameParts(btn), btn.querySelector('.helmx-timeline-row-icon .lucide-x') !== null], [true, null, ['Question', 'Failed', '继续吗？'], true])
  })

  // 3. CSS structure regression: long command ellipsis + subagent inner row parity
  const longCmd = 'cd /root/code/helm && (ls -l /proc/[0-9]*/cwd 2>/dev/null | rg -c helm) && pnpm --filter @helmx/web build && echo done'
  await withHostStyles(rowUi(trace({ toolName: 'bash', status: 'done', durationMs: 1500, input: { command: `${longCmd}\n# ignored` }, resultText: 'ok' })), async ({ host, rerender }) => {
    assertRowStructure(host, { title: 'bash', elapsed: '1.5s', summary: longCmd })
    const summaryEl = host.querySelector<HTMLElement>('.helmx-timeline-row-summary')!
    const ss = getComputedStyle(summaryEl)
    assert.equal(ss.overflowX, 'clip')
    assert.notEqual(ss.overflowY, 'hidden')
    assert.equal(getComputedStyle(host.querySelector('.helmx-timeline-row-content')!).flexWrap, 'nowrap')
    const body = host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
    assert.deepEqual(ariaNameParts(body), ['bash', longCmd, '1.5s'])
    await actClick(body)
    assert.equal(body.querySelector('.helmx-timeline-row-trailing')?.textContent, '1.5s')

    resetServerClock()
    await rerender(rowUi(trace({ toolName: 'bash', status: 'running', startedAt: Date.now() - 120_000, input: { command: 'sleep 1' } })))
    assertRowStructure(host, { title: 'bash', elapsed: '2m00s', summary: 'sleep 1' })
  })

  await withHostStyles(stepGroupUi([
    { kind: 'thinking', thinking: { key: 'sub-think', text: '子代理先检查截断根因' } },
    { kind: 'tool', tool: trace({ key: 'sub-bash', toolName: 'bash', status: 'done', durationMs: 2340, input: { command: 'rg -n "b..." packages/web/src && echo ok' }, resultText: 'ok' }) },
  ], false), async ({ host }) => {
    await actClick(host.querySelector(SUMMARY_BTN_SEL))
    const innerRow = [...host.querySelectorAll<HTMLElement>('.trace-group-steps .helmx-timeline-row')].find((r) => r.querySelector('.helmx-timeline-row-title')?.textContent === 'bash')!
    const wrapper = innerRow.parentElement!
    assertRowStructure(wrapper, { title: 'bash', elapsed: '2.3s', summary: 'rg -n "b..." packages/web/src && echo ok' })
    assert.ok(innerRow.querySelector('.helmx-timeline-row-actions') === null)
    const innerBody = innerRow.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
    assert.equal(innerBody.getAttribute('data-outline-card-id'), null)
    await actClick(innerBody)
    assert.ok(findDetail()?.querySelector('.trace-expanded-body') !== null)
    assert.equal(innerBody.querySelector('.helmx-timeline-row-trailing')?.textContent, '2.3s')
  })
})

test('StepGroup：失败折叠、tooltip 耗时拆分(i18n)、active 手动收起、单思考步与连续同名 RepeatedToolRunRow', async () => {
  // 1. Group never propagates failures upward: no red row, no failed-name summary, no "N failed" badge; only the failed child carries the left × and stays collapsed
  const failSteps: FoldableStep[] = [
    { kind: 'thinking', thinking: { key: 'th1', text: '先检查环境' } },
    { kind: 'tool', tool: trace({ key: 't1', toolName: 'read', durationMs: 120, input: { path: '/a' } }) },
    { kind: 'tool', tool: trace({ key: 't2', toolName: 'bash', status: 'error', isError: true, durationMs: 1380, input: { command: 'pnpm test' }, resultText: 'exit 1' }) },
  ]
  await withMountedRoot(stepGroupUi(failSteps, false), async ({ host }) => {
    const btn = host.querySelector<HTMLButtonElement>(SUMMARY_BTN_SEL)!
    const root = btn.closest<HTMLElement>('.helmx-timeline-row')!
    assert.deepEqual([btn.getAttribute('aria-expanded'), root.hasAttribute('data-error'), root.querySelector('.helmx-timeline-row-icon') !== null, ariaNameParts(btn), btn.querySelector('.helmx-timeline-row-status'), btn.querySelector('.helmx-timeline-row-trailing')?.textContent], [
      'false', false, false, ['Thinking and steps · 3', '1.5s'], null, '1.5s',
    ])
    assert.doesNotMatch(btn.textContent ?? '', /Model|Tools|failed|失败/)

    await actClick(btn)
    assert.equal(host.querySelectorAll('.trace-group-steps .helmx-timeline-row[data-error]').length, 1)
    const fBtn = host.querySelector<HTMLButtonElement>('.trace-group-steps .helmx-timeline-row[data-error] button.helmx-timeline-row-body')!
    const fIcon = fBtn.querySelector<HTMLElement>('.helmx-timeline-row-icon')!
    assert.deepEqual([fBtn.getAttribute('aria-haspopup'), fBtn.querySelector('.helmx-timeline-row-status'), fBtn.querySelector('.helmx-timeline-row-trailing')?.textContent, fIcon.getAttribute('title'), ariaNameParts(fBtn)], ['dialog', null, '1.4s', 'Failed', ['bash', 'Failed', 'pnpm test', '1.4s']])
    assert.doesNotMatch(host.querySelector('.trace-group-steps')?.textContent ?? '', /exit 1/)
    await actClick(fBtn)
    assert.match(findDetail()?.textContent ?? '', /exit 1/)
    await closeDetail()
    await actClick(btn)
    assert.equal(root.hasAttribute('data-error'), false)
  })

  // 2. Hover + keyboard focus tooltip timing breakdown + zh-CN locale switch
  const localeStore = makeTestStore({ locale: 'en' })
  try {
    await withStoreRoot(localeStore, e(StepGroup, {
      steps: [
        { kind: 'thinking', thinking: { key: 'th1', text: 'Check', responseDurationMs: 3200 } },
        { kind: 'tool', tool: trace({ key: 't1', durationMs: 5000 }) },
        { kind: 'tool', tool: trace({ key: 't2', durationMs: 5000, status: 'error', isError: true }) },
      ],
      active: false, conversationId: 1,
    }), async ({ host }) => {
      const btn = host.querySelector<HTMLButtonElement>(SUMMARY_BTN_SEL)!
      assert.equal(btn.querySelector('.helmx-timeline-row-trailing')?.textContent, '13.2s')
      await actHover(btn)
      await waitForCondition(() => document.querySelector('[role="tooltip"]') !== null)
      const tip = document.querySelector('[role="tooltip"]')!
      assert.match(tip.textContent ?? '', /Model 3\.2s/)
      assert.match(tip.textContent ?? '', /Tools 10\.0s/)
      assert.match(tip.textContent ?? '', /cumulative time/)
      assert.equal(btn.getAttribute('aria-describedby'), tip.id)

      await act(async () => { localeStore.setLocale('zh-CN') })
      // 失败不向上传播：切换语言后分组行依旧没有失败徽标，也不报红
      assert.ok(btn.querySelector('.helmx-timeline-row-status') === null && !btn.closest('.helmx-timeline-row')!.hasAttribute('data-error'))
      assert.match(document.querySelector('[role="tooltip"]')?.textContent ?? '', /模型 3\.2s.*工具 10\.0s.*累计耗时/s)

      await actClick(btn)
      await waitForCondition(() => document.querySelector('[role="tooltip"]') === null)
      await act(async () => { btn.focus() })
      await waitForCondition(() => document.querySelector('[role="tooltip"]') !== null)
      assert.match(document.querySelector('[role="tooltip"]')?.textContent ?? '', /模型 3\.2s/)
    })
  } finally {
    localStorage.removeItem('helmx:locale')
  }

  // 3. Active manual collapse sticky across new errors (failures never reopen or override the toggle) + settled total + single thinking delegation
  const activeSteps: FoldableStep[] = [
    { kind: 'tool', tool: trace({ key: 't1', toolName: 'bash', status: 'error', isError: true, durationMs: 400 }) },
    { kind: 'tool', tool: trace({ key: 't2', toolName: 'read', status: 'running' }) },
  ]
  await withMountedRoot(stepGroupUi(activeSteps, true), async ({ host, rerender }) => {
    const btn = host.querySelector<HTMLButtonElement>(SUMMARY_BTN_SEL)!
    assert.equal(btn.getAttribute('aria-expanded'), 'false')
    await actClick(btn)
    assert.equal(btn.getAttribute('aria-expanded'), 'true')
    assert.ok(btn.querySelector('.helmx-timeline-row-trailing') === null && btn.querySelector('.helmx-timeline-row-status') === null)
    await actClick(btn)
    assert.ok(btn.querySelector('.helmx-timeline-row-status') === null && !btn.closest('.helmx-timeline-row')!.hasAttribute('data-error'))

    await rerender(stepGroupUi([activeSteps[0]!, { kind: 'tool', tool: trace({ key: 't2', toolName: 'read', status: 'error', isError: true, durationMs: 100 }) }, { kind: 'tool', tool: trace({ key: 't3', toolName: 'bash', status: 'running' }) }], true))
    assert.deepEqual([btn.getAttribute('aria-expanded'), btn.querySelector('.helmx-timeline-row-status'), btn.closest('.helmx-timeline-row')!.hasAttribute('data-error')], ['false', null, false])

    await rerender(stepGroupUi([activeSteps[0]!, { kind: 'tool', tool: trace({ key: 't2', toolName: 'read', status: 'done', durationMs: 100 }) }], false))
    assert.equal(host.querySelector(SUMMARY_BTN_SEL)?.querySelector('.helmx-timeline-row-trailing')?.textContent, '500ms')
    assert.equal(btn.getAttribute('aria-expanded'), 'false')

    // 同一组跨失败结算后再次活动（重试进入原组）：人工收起保持，直到用户再次点击
    await rerender(stepGroupUi([activeSteps[0]!, { kind: 'tool', tool: trace({ key: 't2', toolName: 'read', status: 'done', durationMs: 100 }) }, { kind: 'tool', tool: trace({ key: 't3', toolName: 'bash', status: 'running', input: { command: 'pnpm test --retry' } }) }], true))
    assert.equal(btn.getAttribute('aria-expanded'), 'false')
    await actClick(btn)
    assert.equal(btn.getAttribute('aria-expanded'), 'true')
    await rerender(stepGroupUi([activeSteps[0]!, { kind: 'tool', tool: trace({ key: 't2', toolName: 'read', status: 'done', durationMs: 100 }) }, { kind: 'tool', tool: trace({ key: 't3', toolName: 'bash', status: 'done', durationMs: 100 }) }], false))
    assert.equal(btn.getAttribute('aria-expanded'), 'true')

    await rerender(stepGroupUi([{ kind: 'thinking', thinking: { key: 'only', text: '单步思路' } }], false))
    const singleBtn = host.querySelector<HTMLButtonElement>('button[aria-haspopup=dialog]')!
    assert.deepEqual([singleBtn.querySelector('.helmx-timeline-row-title')?.textContent, singleBtn.querySelector('.helmx-timeline-row-status'), singleBtn.querySelector('.helmx-timeline-row-trailing')], ['Thinking', null, null])
  })

  // 4. RepeatedToolRunRow: success ×3, failing nested collapse, running sticky collapse, parallel no-badge
  await withMountedRoot(stepGroupUi([
    { kind: 'thinking', thinking: { key: 'th-rep', text: '读取相关源码' } },
    { kind: 'tool', tool: trace({ key: 'r1', toolName: 'read', durationMs: 40, input: { path: 'src/a.ts' }, resultText: 'a' }) },
    { kind: 'tool', tool: trace({ key: 'r2', toolName: 'read', durationMs: 50, input: { path: 'src/b.ts' }, resultText: 'b' }) },
    { kind: 'tool', tool: trace({ key: 'r3', toolName: 'read', durationMs: 60, input: { path: 'src/c.ts' }, resultText: 'c' }) },
    { kind: 'tool', tool: trace({ key: 'b1', toolName: 'bash', durationMs: 100, input: { command: 'pnpm test' } }) },
  ], false), async ({ host }) => {
    const rootBtn = host.querySelector<HTMLButtonElement>(SUMMARY_BTN_SEL)!
    assert.match(rootBtn.textContent ?? '', /Thinking and steps · 5/)
    await actClick(rootBtn)
    const rep = host.querySelector<HTMLElement>('.trace-repeat-run')!
    const repBtn = rep.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
    assert.deepEqual([repBtn.getAttribute('aria-expanded'), repBtn.querySelector('.trace-repeat-count')?.textContent, repBtn.querySelector('.helmx-timeline-row-trailing')?.textContent, repBtn.querySelector('.helmx-timeline-row-icon .lucide-check') !== null], ['false', '×3', '150ms', true])
    assert.match(repBtn.textContent ?? '', /src\/a\.ts, src\/b\.ts, src\/c\.ts/)
    await actClick(repBtn)
    assert.equal(rep.querySelectorAll('.trace-group-steps .helmx-timeline-row').length, 3)
  })

  await withMountedRoot(stepGroupUi([
    { kind: 'thinking', thinking: { key: 'th-f', text: '重试命令' } },
    { kind: 'tool', tool: trace({ key: 'b-ok', toolName: 'bash', durationMs: 50, input: { command: 'echo 1' } }) },
    { kind: 'tool', tool: trace({ key: 'b-err', toolName: 'bash', status: 'error', isError: true, durationMs: 80, input: { command: 'pnpm verify' }, resultText: 'failed line' }) },
  ], false), async ({ host }) => {
    await actClick(host.querySelector(SUMMARY_BTN_SEL))
    const repBtn = host.querySelector<HTMLButtonElement>('.trace-repeat-run button.helmx-timeline-row-body')!
    // 部分失败的连续调用：分组行无红叉、无失败计数、不给 check（避免误报全部成功），保持中性无图标
    assert.deepEqual([repBtn.getAttribute('aria-expanded'), repBtn.querySelector('.helmx-timeline-row-status'), repBtn.closest('.helmx-timeline-row')!.hasAttribute('data-error'), repBtn.querySelector('.helmx-timeline-row-icon'), ariaNameParts(repBtn)], ['false', null, false, null, ['bash', 'echo 1, pnpm verify', '130ms']])
    assert.doesNotMatch(host.textContent ?? '', /failed line/)
    await actClick(repBtn)
    const childBtn = host.querySelector<HTMLButtonElement>('.trace-repeat-run .trace-group-steps .helmx-timeline-row[data-error] button.helmx-timeline-row-body')!
    assert.deepEqual([childBtn.getAttribute('aria-haspopup'), ariaNameParts(childBtn)], ['dialog', ['bash', 'Failed', 'pnpm verify', '80ms']])
    await actClick(childBtn)
    assert.match(findDetail()?.textContent ?? '', /failed line/)
  })

  await withMountedRoot(stepGroupUi([
    { kind: 'thinking', thinking: { key: 'th-u', text: '结算缺结果' } },
    { kind: 'tool', tool: trace({ key: 'u-1', toolName: 'bash', input: { command: 'cmd 1' }, resultText: 'ok' }) },
    { kind: 'tool', tool: trace({ key: 'u-2', toolName: 'bash', status: 'unknown', isError: false, input: { command: 'cmd 2' } }) },
  ], false), async ({ host }) => {
    await actClick(host.querySelector(SUMMARY_BTN_SEL))
    // done + unknown（已结算回合里无对应结果的调用）：没有真实全部成功，不给 check，也不报红
    const repBtn = host.querySelector<HTMLButtonElement>('.trace-repeat-run button.helmx-timeline-row-body')!
    assert.ok(repBtn !== null && repBtn.querySelector('.helmx-timeline-row-icon') === null && repBtn.querySelector('.helmx-timeline-row-status') === null && !repBtn.closest('.helmx-timeline-row')!.hasAttribute('data-error'))
    await actClick(repBtn)
    assert.equal(host.querySelectorAll('.trace-repeat-run .trace-group-steps .helmx-timeline-row[data-error]').length, 0)
  })

  const t0 = 1_700_000_000_000
  await withMountedRoot(stepGroupUi([
    { kind: 'thinking', thinking: { key: 'th-r', text: '连续运行' } },
    { kind: 'tool', tool: trace({ key: 'b-1', toolName: 'bash', status: 'done', durationMs: 20, input: { command: 'cmd 1' } }) },
    { kind: 'tool', tool: trace({ key: 'b-2', toolName: 'bash', status: 'running', input: { command: 'cmd 2' } }) },
  ], true), async ({ host, rerender }) => {
    await actClick(host.querySelector(SUMMARY_BTN_SEL))
    const repBtn = host.querySelector<HTMLButtonElement>('.trace-repeat-run button.helmx-timeline-row-body')!
    assert.ok(repBtn.querySelector('.helmx-timeline-row-status .badge') === null && !/1\/2/.test(repBtn.textContent ?? ''))
    await actClick(repBtn)
    await rerender(stepGroupUi([
      { kind: 'thinking', thinking: { key: 'th-r', text: '连续运行' } },
      { kind: 'tool', tool: trace({ key: 'b-1', toolName: 'bash', status: 'error', isError: true, durationMs: 30, input: { command: 'cmd 1' }, resultText: 'boom' }) },
      { kind: 'tool', tool: trace({ key: 'b-2', toolName: 'bash', status: 'running', input: { command: 'cmd 2' } }) },
    ], true))
    // 新增失败不覆盖人工收起：运行中的连续调用保持折叠、无失败徽标、不报红
    const stickyRep = host.querySelector<HTMLButtonElement>('.trace-repeat-run button.helmx-timeline-row-body')!
    assert.deepEqual([stickyRep.getAttribute('aria-expanded'), stickyRep.querySelector('.helmx-timeline-row-status'), stickyRep.closest('.helmx-timeline-row')!.hasAttribute('data-error')], ['false', null, false])

    await rerender(stepGroupUi([
      { kind: 'tool', tool: trace({ key: 'p-1', toolName: 'read', status: 'done', startedAt: t0, durationMs: 40, endedAt: t0 + 40, input: { path: 'a.ts' } }) },
      { kind: 'tool', tool: trace({ key: 'p-2', toolName: 'read', status: 'running', startedAt: t0, input: { path: 'b.ts' } }) },
      { kind: 'tool', tool: trace({ key: 'p-3', toolName: 'bash', status: 'running', startedAt: t0, input: { command: 'ls' } }) },
    ], true))
    const pBtn = host.querySelector<HTMLButtonElement>(SUMMARY_BTN_SEL)!
    assert.ok(pBtn.querySelector('.helmx-timeline-row-status .badge') === null && !/Parallel|并行|1\/3/.test(pBtn.textContent ?? ''))
    await actClick(pBtn)
    assert.ok(pBtn.querySelector('.helmx-timeline-row-status .badge') === null)
  })

  // 5. 内层连续调用的人工收起存活过外层收起（卸载子组、IO 懒加载）与再次挂载：子组默认值在重新挂载时仍为「运行中打开」，只有沿用人工选择才不会弹开
  const nestedThinking: FoldableStep = { kind: 'thinking', thinking: { key: 'th-n', text: '嵌套组' } }
  const rowcount = (host: HTMLElement) => host.querySelectorAll('.trace-repeat-run .trace-group-steps .helmx-timeline-row').length
  await withMountedRoot(stepGroupUi([
    nestedThinking,
    { kind: 'tool', tool: trace({ key: 'n-1', toolName: 'bash', status: 'running', input: { command: 'cmd 1' } }) },
    { kind: 'tool', tool: trace({ key: 'n-2', toolName: 'bash', status: 'running', input: { command: 'cmd 2' } }) },
  ], true), async ({ host, rerender }) => {
    const outer = () => host.querySelector<HTMLButtonElement>(SUMMARY_BTN_SEL)!
    const inner = () => host.querySelector<HTMLButtonElement>('.trace-repeat-run button.helmx-timeline-row-body')!
    await actClick(outer())
    assert.deepEqual([outer().getAttribute('aria-expanded'), inner().getAttribute('aria-expanded'), rowcount(host)], ['true', 'true', 2])
    await actClick(inner())
    assert.equal(inner().getAttribute('aria-expanded'), 'false')

    const settled: FoldableStep[] = [
      nestedThinking,
      { kind: 'tool', tool: trace({ key: 'n-1', toolName: 'bash', status: 'done', durationMs: 20, input: { command: 'cmd 1' } }) },
      { kind: 'tool', tool: trace({ key: 'n-2', toolName: 'bash', status: 'done', durationMs: 30, input: { command: 'cmd 2' } }) },
    ]
    await actClick(outer())
    await rerender(stepGroupUi(settled, false))
    assert.ok(outer().getAttribute('aria-expanded') === 'false' && host.querySelector('.trace-repeat-run') === null)

    // 同组再次活动，重新挂载子组时沿用之前的手动收起。
    await rerender(stepGroupUi([...settled, { kind: 'tool', tool: trace({ key: 'n-3', toolName: 'bash', status: 'running', input: { command: 'cmd 3' } }) }], true))
    assert.equal(outer().getAttribute('aria-expanded'), 'false')
    await actClick(outer())
    assert.deepEqual([outer().getAttribute('aria-expanded'), inner().getAttribute('aria-expanded'), host.querySelector('.trace-repeat-run .trace-group-steps')], ['true', 'false', null])
    await actClick(inner())
    assert.equal(rowcount(host), 3)

    // 外层手动收起再打开同样卸载/重挂子组：子组选择照样存活
    await actClick(inner())
    assert.equal(inner().getAttribute('aria-expanded'), 'false')
    await actClick(outer())
    assert.ok(outer().getAttribute('aria-expanded') === 'false' && host.querySelector('.trace-repeat-run') === null)
    await actClick(outer())
    assert.deepEqual([inner().getAttribute('aria-expanded'), host.querySelector('.trace-repeat-run .trace-group-steps')], ['false', null])
    await actClick(inner())
    assert.equal(rowcount(host), 3)
  })
})

test('TraceRow 插件 tool.view：replaceRow 详情桥接、presentationMeta 透传与 IO 面板完整交互', async () => {
  resetPluginClientCache()
  const received: Array<Record<string, unknown>> = []
  let cardClicks = 0
  seedPluginClientModule('demo:tv', 'index.tsx', {
    PluginToolRow: (props: Record<string, unknown>) =>
      e(TimelineRow, {
        title: String(props['toolName']), icon: 'bot', summary: 'worker prompt excerpt',
        status: e(StatusLight, { tone: 'done', label: 'Done' }), trailing: '3.21s',
        detail: props['detail'] as ToolViewProps['detail'],
        navigation: { label: 'Open child conversation #77', onClick: () => {} },
        actions: e(TimelineRowAction, null, e('button', { type: 'button', 'aria-label': 'Copy' }, 'copy')),
      }),
    ProbeToolView: (props: Record<string, unknown>) => {
      received.push(props)
      const meta = props.presentationMeta as { workerId?: number } | undefined
      return e('div', { className: 'probe-tool-view' }, `worker:${meta?.workerId ?? 'none'}`)
    },
    CardRow: (props: Record<string, unknown>) => e(TimelineRow, {
      title: `card:${String(props['toolName'])}`,
      detail: props['detail'] as ToolViewProps['detail'],
      navigation: { label: 'Open business', onClick: () => { cardClicks += 1 } },
    }),
  }, 'hash-tv-1')

  const makeTvStore = (locale: 'en' | 'zh-CN' = 'en') =>
    makeTestStore({ locale, plugins: [makePlugin({ id: 'demo:tv', name: 'Demo TV', clientHashes: { 'index.tsx': 'hash-tv-1' } })] })
  const tvUi = (tool: ToolTrace, locale: 'en' | 'zh-CN' = 'en') =>
    e(HostStoreProviders, { value: makeTvStore(locale) }, e(TraceRow, { tool, conversationId: 7 }))

  try {
    // 1. replaceRow + TimelineRow detail + nav + sibling action (22x22)
    await withHostStyles(tvUi(trace({
      key: 'sub-1', toolName: 'subagent', durationMs: 3210, input: { prompt: 'worker prompt excerpt' },
      toolView: { pluginId: 'demo:tv', spec: { id: 'rr', toolNames: ['subagent'], replaceRow: true, foldable: true, client: { module: 'index.tsx', export: 'PluginToolRow' } } },
    })), async ({ host }) => {
      const row = host.querySelector<HTMLElement>('.helmx-timeline-row')!
      const disc = row.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
      const nav = row.querySelector<HTMLButtonElement>('button.helmx-timeline-row-navigation')!
      assert.ok(disc.compareDocumentPosition(nav) & Node.DOCUMENT_POSITION_FOLLOWING)
      assert.ok(!disc.contains(nav) && !nav.contains(disc))
      assert.equal(nav.getAttribute('aria-expanded'), null)
      assert.equal(nav.getAttribute('title'), 'Open child conversation #77')
      assert.ok(nav.querySelector('.helmx-timeline-row-link.lucide-external-link'))
      const actBtn = row.querySelector<HTMLButtonElement>('.helmx-timeline-row-actions button')!
      assert.deepEqual([getComputedStyle(actBtn).width, getComputedStyle(actBtn).height], ['22px', '22px'])
      await actClick(nav)
      assert.ok(findDetail() === null)
      await actClick(disc)
      assert.ok(disc.getAttribute('aria-haspopup') === 'dialog' && findDetail() && !host.querySelector('[data-outline-card-id]'))
    })

    // 2. presentationMeta forwarded, siblingCalls/structuredOutput omitted (replaceRow + inline)
    const meta = { workerId: 42 }
    await withMountedRoot(tvUi(trace({
      key: 'tool:c1', callId: 'c1', toolName: 'dispatch_demo', resultText: 'ok', presentationMeta: meta,
      toolView: { pluginId: 'demo:tv', spec: { id: 'p1', toolNames: ['dispatch_demo'], replaceRow: true, client: { module: 'index.tsx', export: 'ProbeToolView' } } },
    })), async ({ host, rerender }) => {
      await waitForCondition(() => host.querySelector('.probe-tool-view') !== null)
      assert.equal(host.querySelector('.probe-tool-view')?.textContent, 'worker:42')
      const last = received.at(-1)!
      assert.deepEqual([last.callId, last.conversationId, last.presentationMeta, 'siblingCalls' in last, 'structuredOutput' in last], ['c1', 7, meta, false, false])

      await rerender(tvUi(trace({
        key: 'tool:c2', callId: 'c2', toolName: 'dispatch_demo', resultText: 'inline-ok', presentationMeta: meta,
        toolView: { pluginId: 'demo:tv', spec: { id: 'p2', toolNames: ['dispatch_demo'], client: { module: 'index.tsx', export: 'ProbeToolView' } } },
      })))
      await waitForCondition(() => host.querySelector('.trace-toolview .probe-tool-view') !== null)
      assert.ok(host.querySelector('.helmx-timeline-row') !== null)
      assert.equal(received.at(-1)!.presentationMeta, meta)
    })

    // 3. replaceRow host IO detail (truncation, artifact, raw, zh-CN running native bash detail)
    await withMountedRoot(tvUi(trace({
      key: 'tool:sw-1', callId: 'sw-1', toolName: 'swarm_dispatch_worker',
      input: { name: 'author', prompt: 'Line 1: audit auth\nLine 2: run tests' },
      resultText: 'Dispatched @author (#51), brief=#1.', resultTruncation: { truncated: true, totalLines: 120 }, resultEntryId: 99,
      presentationMeta: { workerConversationId: 51, seq: 1 }, artifactRef: 'art_sw_1',
      toolView: { pluginId: 'demo:tv', spec: { id: 'sw', toolNames: ['swarm_dispatch_worker'], replaceRow: true, client: { module: 'index.tsx', export: 'CardRow' } } },
    })), async ({ host, rerender }) => {
      const toggle = host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
      await actClick(host.querySelector('.helmx-timeline-row-navigation'))
      assert.equal(cardClicks, 1)
      assert.ok(findDetail() === null)
      await actClick(toggle)
      const panel = findDetail()!
      assert.match(panel.textContent ?? '', /Line 1: audit auth\nLine 2: run tests/)
      assert.match(panel.textContent ?? '', /Load more preview/)
      assert.equal(buttonByText(panel, /^Open full artifact$/).title, 'art_sw_1')
      assert.equal(buttonByText(panel, 'Copy output').disabled, true)
      await actClick(panel.querySelector('.trace-raw .btn-inline'))
      assert.match(panel.textContent ?? '', /"workerConversationId": 51/)
      await closeDetail()
      assert.ok(findDetail() === null)

      await rerender(tvUi(trace({
        key: 'tool:b-1', callId: 'b-1', toolName: 'bash', status: 'running', input: { command: 'echo hi' },
        toolView: { pluginId: 'demo:tv', spec: { id: 'bc', toolNames: ['bash'], replaceRow: true, client: { module: 'index.tsx', export: 'CardRow' } } },
      }), 'zh-CN'))
      await actClick(host.querySelector('button.helmx-timeline-row-body'))
      assert.ok(findDetail()?.querySelector('.trace-cmd-head') && !findDetail()?.querySelector('.trace-kv'))
      assert.match(findDetail()?.textContent ?? '', /执行中，暂无输出。/)
    })
  } finally {
    resetPluginClientCache()
  }
})

test('工具详情按需加载插件正文，连续切换、原始诊断和加载失败均由宿主承接', async () => {
  resetPluginClientCache()
  const received: ToolDetailProps[] = []
  const pluginId = 'demo:detail'
  seedPluginClientModule(pluginId, 'details.tsx', {
    Detail: (props: ToolDetailProps) => {
      received.push(props)
      return e('button', { type: 'button', onClick: props.onClose }, 'Open target')
    },
  }, 'detail-hash')
  const model = makeTestStore({ plugins: [makePlugin({ id: pluginId, clientHashes: { 'details.tsx': 'detail-hash' } })] })
  const tool = (callId: string, exp: string): FoldableStep => ({ kind: 'tool', tool: trace({
    key: callId, callId, toolName: 'demo_tool', status: 'error', isError: true,
    input: { nested: { password: 'private-text', data: callId } }, resultText: 'dispatch diagnostic',
    presentationMeta: { id: callId }, resultEntryId: 8, resultTruncation: { truncated: true }, artifactRef: 'art_1',
    toolView: { pluginId, spec: { id: 'detail', toolNames: ['demo_tool'], detailClient: { module: 'details.tsx', export: exp } } },
  }) })
  try {
    await withMountedRoot(e(HostStoreProviders, { value: model }, e(StepGroup, {
      steps: [tool('first', 'Detail'), tool('second', 'Missing')], active: true, autoOpen: true, conversationId: 7,
    })), async ({ host }) => {
      assert.equal(received.length, 0)
      await actClick(host.querySelector('.trace-group-steps .helmx-timeline-row-body'))
      await waitForCondition(() => received.length > 0)
      const panel = findDetail()!
      assert.deepEqual([received.at(-1)?.callId, received.at(-1)?.conversationId, received.at(-1)?.presentationMeta, received.at(-1)?.status], ['first', 7, { id: 'first' }, 'error'])
      assert.match(panel.textContent ?? '', /1\/2.*Open target.*dispatch diagnostic.*Load more preview.*Raw data.*Open full artifact/s)
      assert.doesNotMatch(panel.textContent ?? '', /private-text|"nested"/)
      await actClick(buttonByText(panel, 'Raw data'))
      assert.match(panel.textContent ?? '', /"nested".*"password": "\[REDACTED\]"/s)
      await actClick(panel.querySelector('.helmx-timeline-detail-navigation button:last-child'))
      await waitForCondition(() => (panel.textContent ?? '').includes('Missing'))
      assert.ok(findDetail() === panel)
      assert.match(panel.textContent ?? '', /2\/2.*dispatch diagnostic.*Raw data/s)
      assert.doesNotMatch(panel.textContent ?? '', /"nested"|Open target/)
      await actClick(panel.querySelector('.helmx-timeline-detail-navigation button:first-child'))
      await actClick(buttonByText(panel, 'Open target'))
      assert.ok(findDetail() === null)
    })
    const failedRow = trace({
      toolName: 'unavailable_tool', resultText: 'record still available',
      toolView: { pluginId, spec: { id: 'missing-row', toolNames: ['unavailable_tool'], replaceRow: true, client: { module: 'details.tsx', export: 'MissingRow' } } },
    })
    await withMountedRoot(e(HostStoreProviders, { value: model }, e(TraceRow, { tool: failedRow, conversationId: 7 })), async ({ host }) => {
      await waitForCondition(() => (host.textContent ?? '').includes('MissingRow'))
      await actClick(host.querySelector('.helmx-timeline-row-body'))
      assert.match(findDetail()?.textContent ?? '', /record still available/)
    })
  } finally {
    model.dispose()
    resetPluginClientCache()
  }
})

test('通用工具详情按文本与 JSON 展示，长行可展开，复制使用原输出', async () => {
  const input = '连续中文任务指令和很长的路径'.repeat(240) + '任务末尾'
  const resultText = '{"ok":true,"data":[1,2]}'
  await withMockClipboard(async (clipboard) => {
    await withMountedRoot(bodyUi(trace({ toolName: 'demo_tool', input: { prompt: input }, resultText })), async ({ host }) => {
      const prose = host.querySelector('.helmx-tool-detail-text')!
      assert.ok(prose.textContent?.startsWith('连续中文') && !prose.textContent.includes('任务末尾'))
      assert.ok(prose.closest('pre') === null)
      await actClick(buttonByText(host, 'Show more'))
      assert.equal(prose.textContent, input)
      assert.match(host.querySelector('pre')?.textContent ?? '', /^{\n  "ok": true,/)
      await actClick(buttonByText(host, 'Copy output'))
      assert.deepEqual(clipboard.copied, [resultText])
    })
  })
})

test('ConversationTimeline 端到端装配：presentationMeta 透传与 TimelineToolCallsContext 按 toolName 分片隔离', async () => {
  resetPluginClientCache()
  const receivedProps = new Map<string, Record<string, unknown>>()
  const observedShards = new Map<string, ReadonlyArray<{ callId: string; status: string; presentationMeta?: Readonly<Record<string, unknown>> }>>()
  const shardRenders = new Map<string, number>()

  const SubagentShardObserver = React.memo(function SubagentShardObserver({ callId }: { callId: string }) {
    const calls = useTimelineToolCalls('subagent')
    observedShards.set(callId, calls)
    shardRenders.set(callId, (shardRenders.get(callId) ?? 0) + 1)
    return e('span', { className: 'subagent-shard-observer', 'data-call-id': callId, 'data-latest': String(calls.length === 0 || calls.at(-1)?.callId === callId) }, `slice:${calls.length}`)
  })
  seedPluginClientModule('demo:wf-probe', 'index.tsx', {
    SubagentProbe: (props: Record<string, unknown>) => {
      const callId = String(props['callId'])
      receivedProps.set(callId, props)
      return e('div', { className: 'subagent-probe' }, callId, e(SubagentShardObserver, { callId }))
    },
  }, 'h-tl-1')

  const baseConv = makeConversation(1, { title: '主会话', cwd: '/repo', model: 'faux/m1', createdAt: 1, updatedAt: 1 })
  const uiContributions = [{ pluginId: 'demo:wf-probe', surface: 'tool.view' as const, spec: { id: 'sp', toolNames: ['subagent'], replaceRow: true, client: { module: 'index.tsx', export: 'SubagentProbe' } } }]
  const plugins = [makePlugin({ id: 'demo:wf-probe', clientHashes: { 'index.tsx': 'h-tl-1' } })]
  const metaNative = { ok: true, execution: { conversationId: 42 } }
  const metaExternal = { ok: true, execution: { executionId: 'pane-99' } }
  const initialEntries: ConversationEntry[] = [
    { id: 1, kind: 'helmx.input', data: { text: '执行子任务', origin: 'human' } },
    { id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'sub_1', name: 'subagent', arguments: { prompt: '首轮' } }, { type: 'toolCall', id: 'ext_1', name: 'subagent', arguments: { prompt: '外部首轮', agentType: 'herdr:codex' } }] }] },
    { id: 3, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'sub_1', toolName: 'subagent', content: [{ type: 'text', text: '首轮完成' }], details: metaNative, isError: false }] },
    { id: 4, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'ext_1', toolName: 'subagent', content: [{ type: 'text', text: '外部首轮完成' }], details: metaExternal, isError: false }] },
  ]
  const noop = () => {}
  const tlUi = (entries: ConversationEntry[], live?: ConversationLive) =>
    e(HostStoreProviders, { value: makeTestStore({ conversations: [baseConv], conversationDetails: { 1: { ...baseConv, entries } }, conversationLives: live ? { 1: live } : {}, plugins, uiContributions }) },
      e(ConversationTimeline, { conversation: live ? { ...baseConv, status: 'working' } : baseConv, detailEntries: entries, ...(live ? { live } : {}), onRequestEdit: noop }))

  try {
    await withMountedRoot(tlUi(initialEntries), async ({ host, rerender }) => {
      await waitForCondition(() => host.querySelectorAll('.subagent-probe').length === 2)
      assert.deepEqual(receivedProps.get('sub_1')!['presentationMeta'], metaNative)
      assert.deepEqual(receivedProps.get('ext_1')!['presentationMeta'], metaExternal)
      assert.equal('structuredOutput' in receivedProps.get('sub_1')!, false)
      assert.equal('siblingCalls' in receivedProps.get('sub_1')!, false)

      const initialShard = observedShards.get('sub_1')!
      assert.deepEqual(initialShard.map((c) => c.callId), ['sub_1', 'ext_1'])
      assert.equal(observedShards.get('ext_1'), initialShard)
      const rendersBefore = shardRenders.get('sub_1')!

      const withBash: ConversationEntry[] = [
        ...initialEntries,
        { id: 5, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'bash_1', name: 'bash', arguments: { command: 'ls' } }] }] },
        { id: 6, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'bash_1', toolName: 'bash', content: [{ type: 'text', text: 'ok' }], details: { exitCode: 0 }, isError: false }] },
      ]
      await rerender(tlUi(withBash, { conversationId: 1, updatedAt: 200, text: '正在继续处理…', tools: [{ callId: 'read_live', toolName: 'read', status: 'running', input: { path: 'a.ts' } }] }))
      await waitForCondition(() => host.textContent?.includes('正在继续处理…') === true)
      assert.equal(observedShards.get('sub_1'), initialShard)
      assert.equal(shardRenders.get('sub_1'), rendersBefore)

      await rerender(tlUi([...withBash, { id: 7, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'sub_2', name: 'subagent', arguments: { resume: 42, prompt: '续接' } }] }] }]))
      await waitForCondition(() => host.querySelectorAll('.subagent-probe').length === 3)
      const updated = observedShards.get('sub_1')!
      assert.notEqual(updated, initialShard)
      assert.deepEqual(updated.map((c) => c.callId), ['sub_1', 'ext_1', 'sub_2'])
      assert.equal(updated[0], initialShard[0])
      assert.deepEqual([host.querySelector('[data-call-id="sub_1"]')?.getAttribute('data-latest'), host.querySelector('[data-call-id="sub_2"]')?.getAttribute('data-latest')], ['false', 'true'])
    })
  } finally {
    resetPluginClientCache()
  }
})

test('AssistantTurnView：子任务批处理、TurnTouchedFilesBar 联动与防误路由、敏感入参脱敏回归', async () => {
  resetPluginClientCache()
  seedPluginClientModule('demo:subtasks', 'index.tsx', {
    SubRow: (props: Record<string, unknown>) =>
      e(TimelineRow, {
        title: String((props['input'] as { name?: string } | undefined)?.name ?? props['toolName']),
        icon: 'bot', summary: String(props['status']), detail: props['detail'] as ToolViewProps['detail'],
        statusLight: e(StatusLight, { status: props['status'] === 'running' ? 'working' : props['status'] === 'error' ? 'failed' : 'done', label: String(props['status']) }),
      }),
  }, 'h1')
  const workbenchCalls: Array<{ tab?: string; conversationId?: number; params?: Record<string, unknown> }> = []
  const subStore = makeTestStore({
    locale: 'en',
    plugins: [
      makePlugin({ id: 'demo:subtasks', clientHashes: { 'index.tsx': 'h1' } }),
      makePlugin({ id: 'builtin:changes', actions: ['inspect_workspace', 'inspect_workspace_file'] }),
    ],
    uiContributions: [{ pluginId: 'builtin:changes', surface: 'workbench.panel', spec: { id: 'changes', label: { en: 'Changes', 'zh-CN': '变更' }, icon: 'file-diff', layout: 'full-bleed', preferredWidth: 'wide', purpose: 'workspace-changes', client: { module: 'index.tsx', export: 'X' } } }],
    actionOverrides: { openRightWorkbench: (opts) => { if (opts) workbenchCalls.push(opts) } },
  })
  const makeCardView = (toolNames: string[]) => ({ pluginId: 'demo:subtasks', spec: { id: `c-${toolNames[0]}`, toolNames, replaceRow: true, client: { module: 'index.tsx', export: 'SubRow' } } })
  const conv = makeConversation({ id: 9, status: 'idle', cwd: '/repo' })
  const t0 = 1_700_000_000_000

  const makeSubTurn = (running: boolean): Parameters<typeof AssistantTurnView>[0]['turn'] => ({
    kind: 'assistant', key: 'turn:9', entryIds: [901, 902], live: running,
    segments: [
      { kind: 'tool', key: 'tool:sub1', tool: trace({ key: 'tool:sub1', callId: 'sub1', toolName: 'subagent', status: running ? 'running' : 'done', startedAt: t0, ...(running ? {} : { durationMs: 2000, endedAt: t0 + 2000 }), input: { name: 'Worker Alpha' }, toolView: makeCardView(['subagent']) }) },
      { kind: 'tool', key: 'tool:sub2', tool: trace({ key: 'tool:sub2', callId: 'sub2', toolName: 'subagent', status: running ? 'running' : 'done', startedAt: t0, ...(running ? {} : { durationMs: 2500, endedAt: t0 + 2500 }), input: { name: 'Worker Beta' }, toolView: makeCardView(['subagent']) }) },
      { kind: 'step-group', key: 'group:2', stepCount: 1, steps: [{ kind: 'tool', tool: trace({ key: 'tool:edit1', toolName: 'edit', input: { path: '/repo/src/app.ts' }, presentationMeta: validEditMeta([{ kind: 'add', newLine: 1, text: 'new line' }]) }) }] },
      { kind: 'text', key: 'text:3', text: 'All subtasks finished.' },
    ],
  })

  try {
    await withStoreRoot(subStore, e(AssistantTurnView, { turn: makeSubTurn(true), conversation: conv, onForkFromHere: async () => {} }), async ({ host, rerender }) => {
      const batchBtn = host.querySelector<HTMLButtonElement>('.trace-subtask-batch button.helmx-timeline-row-body')!
      assert.equal(batchBtn.getAttribute('aria-expanded'), 'true')
      assert.match(batchBtn.textContent ?? '', /Subtasks \(2\)/)
      assert.doesNotMatch(batchBtn.textContent ?? '', /Parallel|并行|0\/2/)

      // 运行中人工收起 → 结算 → 同一批次再次活动：收起保持（新失败结算不清除人工操作），用户点击才重新打开
      await actClick(batchBtn)
      assert.equal(batchBtn.getAttribute('aria-expanded'), 'false')
      await rerender(e(AssistantTurnView, { turn: makeSubTurn(false), conversation: conv, onForkFromHere: async () => {} }))
      const settledBtn = host.querySelector<HTMLButtonElement>('.trace-subtask-batch button.helmx-timeline-row-body')!
      assert.deepEqual([settledBtn.getAttribute('aria-expanded'), settledBtn.querySelector('.helmx-timeline-row-trailing')?.textContent], ['false', '2.5s'])
      assert.match(settledBtn.textContent ?? '', /2\/2/)
      await rerender(e(AssistantTurnView, { turn: makeSubTurn(true), conversation: conv, onForkFromHere: async () => {} }))
      const rerunBtn = host.querySelector<HTMLButtonElement>('.trace-subtask-batch button.helmx-timeline-row-body')!
      assert.equal(rerunBtn.getAttribute('aria-expanded'), 'false')
      await actClick(rerunBtn)
      assert.equal(rerunBtn.getAttribute('aria-expanded'), 'true')

      await rerender(e(AssistantTurnView, { turn: makeSubTurn(false), conversation: conv, onForkFromHere: async () => {} }))
      const settledAgainBtn = host.querySelector<HTMLButtonElement>('.trace-subtask-batch button.helmx-timeline-row-body')!
      assert.equal(settledAgainBtn.getAttribute('aria-expanded'), 'true')
      await actClick(settledAgainBtn)
      assert.equal(settledAgainBtn.getAttribute('aria-expanded'), 'false')

      await act(async () => { host.querySelector('.trace-subtask-batch')!.dispatchEvent(new CustomEvent('helmx:reveal-outline-card', { detail: { cardId: 'tool:sub2' }, bubbles: true })) })
      assert.equal(settledAgainBtn.getAttribute('aria-expanded'), 'true')

      const touched = host.querySelector('.turn-touched-files-head')!
      assert.match(touched.textContent ?? '', /Modified files \(1\)/)
      assert.match(touched.textContent ?? '', /\+1/)
      await actClick(buttonByText(host, /^View changes$/))
      assert.deepEqual(workbenchCalls[0], { tab: 'plugin:builtin:changes/changes', conversationId: 9, params: { scope: 'turn', turnEntryId: '901' } })

      // 桌面不再展开内联 diff：chip 打开居中 ModalDialog，详情态「查看变更」收起弹窗并带文件跳转工作台（范围保持本回合）
      const touchedChip = host.querySelector<HTMLButtonElement>('.turn-touched-file-chip')!
      assert.equal(touchedChip.getAttribute('aria-haspopup'), 'dialog')
      await actClick(touchedChip)
      const viewer = document.querySelector<HTMLElement>('.turn-touched-viewer-modal[role="dialog"]')!
      assert.ok(viewer !== null && host.querySelector('.turn-touched-diff-panel') === null)
      assert.match(viewer.textContent ?? '', /new line/)
      assert.ok(viewer.querySelector('.turn-touched-viewer-pos') === null)
      await actClick(buttonByText(viewer, /^View changes$/))
      assert.deepEqual(workbenchCalls[1], { tab: 'plugin:builtin:changes/changes', conversationId: 9, params: { scope: 'turn', turnEntryId: '901', file: '/abs/x.ts' } })
      assert.ok(document.querySelector('.turn-touched-viewer-modal') === null)
    })

    // Decoy changes panel without capability must not expose View changes
    const decoyStore = makeTestStore({
      locale: 'en', plugins: [makePlugin({ id: 'thirdparty:decoy', actions: [] })],
      uiContributions: [{ pluginId: 'thirdparty:decoy', surface: 'workbench.panel', spec: { id: 'changes', label: { en: 'Changes', 'zh-CN': '变更' }, client: { module: 'index.tsx', export: 'Fake' } } }],
    })
    await withStoreRoot(decoyStore, e(AssistantTurnView, { turn: makeSubTurn(false), conversation: conv, onForkFromHere: async () => {} }), async ({ host }) => {
      assert.equal([...host.querySelectorAll('button')].some((b) => b.textContent?.includes('View changes')), false)
    })

    // Non-dispatch cards stay out of batch, 0ms sequential not Parallel, partially failed batch stays neutral (no auto-expand, no red, no light), secrets redacted & Raw data collapsed
    const regTurn: Parameters<typeof AssistantTurnView>[0]['turn'] = {
      kind: 'assistant', key: 'turn:22', entryIds: [2201], live: false,
      segments: [
        ...(['update_steps', 'plan_propose', 'swarm_board_read', 'swarm_board_post'] as const).map((name) => ({ kind: 'tool' as const, key: `tool:${name}`, tool: trace({ key: `tool:${name}`, toolName: name, toolView: makeCardView([name]) }) })),
        { kind: 'tool', key: 'tool:sub1', tool: trace({ key: 'tool:sub1', toolName: 'subagent', status: 'done', startedAt: t0, durationMs: 0, endedAt: t0, input: { name: 'Alpha' }, toolView: makeCardView(['subagent']) }) },
        { kind: 'tool', key: 'tool:sub2', tool: trace({ key: 'tool:sub2', toolName: 'subagent', status: 'error', isError: true, startedAt: t0, input: { name: 'Beta' }, toolView: makeCardView(['subagent']) }) },
        { kind: 'step-group', key: 'group:g1', stepCount: 1, steps: [{ kind: 'tool', tool: trace({ key: 'tool:gen-err', toolName: 'webhook_call', status: 'error', isError: true, input: { token: 'super-secret-token', apiKey: 'sk-abc', endpoint: '/hooks/build' } }) }] },
      ],
    }
    await withStoreRoot(subStore, e(AssistantTurnView, { turn: regTurn, conversation: conv, onForkFromHere: async () => {} }), async ({ host }) => {
      const batches = host.querySelectorAll('.trace-subtask-batch')
      assert.equal(batches.length, 1)
      const bh = batches[0]!.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
      const bhBadge = bh.querySelector('.helmx-timeline-row-status .badge')
      // 部分失败的子任务批次：不因失败自动展开、不报红、不出失败灯，仅保留中性 1/2 真实进度
      assert.deepEqual([bh.getAttribute('aria-expanded'), bhBadge?.textContent, bhBadge?.classList.contains('badge-neutral'), bh.closest('.helmx-timeline-row')!.hasAttribute('data-error'), bh.closest('.helmx-timeline-row')!.querySelector('.helmx-status-light'), batches[0]!.querySelector(':scope > [hidden]')?.hasAttribute('hidden')], ['false', '1/2', true, false, null, true])
      assert.doesNotMatch(bh.textContent ?? '', /Parallel|failed|失败/)
      const process = host.querySelector<HTMLButtonElement>('[data-process-toggle="shell"]')
      if (process?.getAttribute('aria-expanded') === 'false') await actClick(process)
      await actClick(bh)
      const firstTask = batches[0]!.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!
      await actClick(firstTask)
      assert.match(findDetail()?.textContent ?? '', /Alpha/)
      await actKey(findDetail(), 'ArrowRight')
      assert.match(findDetail()?.textContent ?? '', /Beta/)
      await closeDetail()
      await waitForCondition(() => document.activeElement === firstTask)
      await actClick(bh)

      assert.doesNotMatch(host.textContent ?? '', /super-secret-token|sk-abc/)
      const errGroupBtn = host.querySelector<HTMLButtonElement>('.trace-group:not(.trace-subtask-batch) > .helmx-timeline-row-container .helmx-timeline-row button.helmx-timeline-row-body')!
      assert.equal(errGroupBtn.getAttribute('aria-expanded'), 'false')
      await actClick(errGroupBtn)
      const errChildBtn = host.querySelector<HTMLButtonElement>('.trace-group-steps .helmx-timeline-row[data-error] button.helmx-timeline-row-body')!
      assert.match(errChildBtn.textContent ?? '', /endpoint=\/hooks\/build/)
      await actClick(errChildBtn)
      const rawToggles = [...findDetail()!.querySelectorAll<HTMLButtonElement>('button.btn-inline')].filter((b) => b.textContent?.includes('Raw data'))
      assert.ok(rawToggles.length >= 1 && rawToggles.every((t) => t.getAttribute('aria-expanded') === 'false'))
      assert.doesNotMatch(findDetail()?.textContent ?? '', /super-secret-token|sk-abc/)
    })

    // Default TurnTouchedFilesContext + inputKvEntries redaction
    function Probe() { return e('span', { 'data-probe': useTurnTouchedFiles().map((f) => f.path).join(',') }) }
    await withMountedRoot(e(Probe), async ({ host }) => { assert.equal(host.querySelector('[data-probe]')?.getAttribute('data-probe'), '') })
    assert.deepEqual(inputKvEntries({ token: 'secret-tok', password: 'pw', maxTokens: 500, endpoint: '/ok' }), [
      { key: 'token', value: '[REDACTED]', format: 'text' },
      { key: 'password', value: '[REDACTED]', format: 'text' },
      { key: 'maxTokens', value: '500', format: 'text' },
      { key: 'endpoint', value: '/ok', format: 'text' },
    ])
  } finally {
    resetPluginClientCache()
  }
})

const touchedFileWorkbench = (workbenchCalls: Array<{ tab?: string; conversationId?: number; params?: Record<string, unknown> }>) => makeTestStore({
  locale: 'en',
  plugins: [makePlugin({ id: 'builtin:changes', actions: ['inspect_workspace', 'inspect_workspace_file'] })],
  uiContributions: [{ pluginId: 'builtin:changes', surface: 'workbench.panel', spec: { id: 'changes', label: { en: 'Changes', 'zh-CN': '变更' }, icon: 'file-diff', layout: 'full-bleed', preferredWidth: 'wide', purpose: 'workspace-changes', client: { module: 'index.tsx', export: 'X' } } }],
  actionOverrides: { openRightWorkbench: (opts) => { if (opts) workbenchCalls.push(opts) } },
})

test('TurnTouchedFilesBar：桌面居中 ModalDialog 预览 diff（列表/详情/返回、上一项下一项与安全左右键、完整文件固定意图、焦点归还）', async () => {
  const { isSafeArrowPagingTarget, resolveAdjacentDiffFileKey } = await import('../src/conversation/turn-touched-viewer-model.js')
  const workbenchCalls: Array<{ tab?: string; conversationId?: number; params?: Record<string, unknown> }> = []
  const fileCalls: Array<Parameters<ReturnType<typeof makeTestStore>['actions']['openFilePreview']>[0]> = []
  const store = touchedFileWorkbench(workbenchCalls)
  stubStoreActions(store, { openFilePreview: (opts) => { if (opts.mode === 'pinned') opts.onPromote?.(); fileCalls.push(opts) } })
  const conv = makeConversation({ id: 12, status: 'idle', cwd: '/repo' })
  const paths = [
    '/repo/packages/ui/src/primitives/roving-nav.ts',
    '/repo/packages/ui/src/index.ts',
    '/repo/packages/web/src/index.ts',
    '/repo/packages/ui/src/primitives/use-disclosure.ts',
    '/repo/packages/ui/src/primitives/TimelineRow.tsx',
    '/repo/packages/ui/src/primitives/ExecutionCard.tsx',
    '/repo/packages/web/src/conversation/AssistantTurn.tsx',
    '/repo/packages/web/src/styles/timeline.css',
  ]
  const multiTurn: Parameters<typeof AssistantTurnView>[0]['turn'] = {
    kind: 'assistant', key: 'turn:multi-compact', entryIds: [1201], live: false,
    segments: [
      {
        kind: 'step-group', key: 'g-multi', stepCount: paths.length,
        steps: paths.map((p, idx) => ({
          kind: 'tool',
          tool: trace({
            key: `tool:e${idx}`, toolName: 'edit', input: { path: p },
            presentationMeta: { ...validEditMeta([{ kind: 'add', newLine: 1, text: `change-${idx}` }]), path: p },
          }),
        })),
      },
      { kind: 'text', key: 't-multi', text: 'Done.' },
    ],
  }
  const viewerEl = () => document.querySelector<HTMLElement>('.turn-touched-viewer-modal[role="dialog"]')
  const viewerPos = () => viewerEl()?.querySelector('.turn-touched-viewer-pos')?.textContent ?? null
  const fileBtn = (label: string) => viewerEl()!.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!

  await withFetchStub(async () => new Response(new Blob(['ok\n'], { type: 'text/plain; charset=utf-8' }), { status: 200 }), async () => {
    await withStoreRoot(store, e(AssistantTurnView, { turn: multiTurn, conversation: conv, onForkFromHere: async () => {} }), async ({ host }) => {
      const wrap = host.querySelector<HTMLDivElement>('.turn-touched-files-wrap')!
      assert.equal(wrap.hasAttribute('data-single'), false)

      const chips = [...host.querySelectorAll<HTMLButtonElement>('button.turn-touched-file-chip')]
      assert.equal(chips.length, 8)
      assert.deepEqual(chips.map((c) => c.hasAttribute('data-overflow-chip')), [false, false, false, false, false, false, true, true])
      assert.equal(chips[0]!.querySelector('.turn-touched-path-compact')?.textContent, 'roving-nav.ts')
      assert.equal(chips[1]!.querySelector('.turn-touched-path-compact')?.textContent, 'ui/src/index.ts')
      assert.equal(chips[2]!.querySelector('.turn-touched-path-compact')?.textContent, 'web/src/index.ts')
      assert.deepEqual([chips[0]!.getAttribute('aria-haspopup'), chips[0]!.getAttribute('aria-expanded')], ['dialog', 'false'])

      // 桌面「全部」同样可见：打开居中 ModalDialog 列出全部 8 个文件（主文件名 + 目录副行），不再拉长时间线
      const allBtn = host.querySelector<HTMLButtonElement>('.turn-touched-head-all-btn')!
      await actClick(allBtn)
      const viewer = viewerEl()
      assert.ok(viewer !== null && host.querySelector('.turn-touched-diff-panel') === null)
      assert.equal(allBtn.getAttribute('aria-expanded'), 'true')
      const rows = [...viewer.querySelectorAll<HTMLButtonElement>('.turn-touched-viewer-row')]
      assert.equal(rows.length, 8)
      assert.equal(rows[1]!.querySelector('.turn-touched-viewer-row-name')?.textContent, 'index.ts')
      assert.equal(rows[1]!.querySelector('.turn-touched-viewer-row-dir')?.textContent, 'packages/ui/src')
      assert.ok(viewer.querySelector('.turn-touched-viewer-pos') === null)

      // 列表钻入详情：完整路径 meta、位置 2/8，前后项均可用
      await actClick(rows[1]!)
      assert.match(viewer.textContent ?? '', /change-1/)
      assert.equal(viewer.querySelector('.turn-touched-viewer-detail-path')?.textContent, 'packages/ui/src/index.ts')
      assert.deepEqual([viewerPos(), fileBtn('Previous file').getAttribute('aria-disabled'), fileBtn('Next file').getAttribute('aria-disabled')], ['2/8', 'false', 'false'])

      // 上一项/下一项按钮翻页：标题、位置与正文随之切换
      await actClick(fileBtn('Next file'))
      assert.deepEqual([viewerPos(), viewer.querySelector('.turn-touched-viewer-title')?.textContent], ['3/8', 'web/src/index.ts'])
      assert.match(viewer.textContent ?? '', /change-2/)
      assert.doesNotMatch(viewer.textContent ?? '', /change-1/)

      // 左右键翻页：ArrowRight 下一项、ArrowLeft 上一项；带修饰键不劫持（浏览器/终端和弦照常）
      const rightEv = await actKey(viewer, 'ArrowRight')
      assert.deepEqual([rightEv.defaultPrevented, viewerPos()], [true, '4/8'])
      const ctrlEv = await actKey(viewer, 'ArrowRight', { ctrlKey: true })
      assert.deepEqual([ctrlEv.defaultPrevented, viewerPos()], [false, '4/8'])
      await actKey(viewer, 'ArrowLeft')
      assert.equal(viewerPos(), '3/8')

      // 安全左右键：可编辑控件与仍可继续横向滚动的目标上让位（纯函数直测）
      const sandbox = document.createElement('div')
      sandbox.className = 'helmx-modal'
      const scroller = document.createElement('div')
      scroller.style.overflowX = 'auto'
      Object.defineProperties(scroller, { clientWidth: { configurable: true, value: 100 }, scrollWidth: { configurable: true, value: 500 }, scrollLeft: { configurable: true, writable: true, value: 120 } })
      const inner = document.createElement('span')
      const input = document.createElement('input')
      scroller.append(inner, input)
      sandbox.append(scroller)
      document.body.append(sandbox)
      try {
        // 仍可继续滚动的一侧让位原生滚动；滚到头的一侧、可编辑控件与弹窗外的目标才允许翻页
        assert.deepEqual([isSafeArrowPagingTarget(inner, 'ArrowLeft'), isSafeArrowPagingTarget(inner, 'ArrowRight')], [false, false])
        scroller.scrollLeft = 0
        assert.deepEqual([isSafeArrowPagingTarget(inner, 'ArrowLeft'), isSafeArrowPagingTarget(inner, 'ArrowRight')], [true, false])
        scroller.scrollLeft = 400
        assert.deepEqual([isSafeArrowPagingTarget(inner, 'ArrowLeft'), isSafeArrowPagingTarget(inner, 'ArrowRight'), isSafeArrowPagingTarget(scroller, 'ArrowRight')], [false, true, true])
        assert.deepEqual([isSafeArrowPagingTarget(input, 'ArrowRight'), isSafeArrowPagingTarget(document.body, 'ArrowRight'), isSafeArrowPagingTarget(sandbox, 'ArrowRight')], [false, false, true])
      } finally { sandbox.remove() }
      assert.deepEqual([resolveAdjacentDiffFileKey([], 'x', 1), resolveAdjacentDiffFileKey([{ conversationId: 12, path: '/a', displayPath: '/a', outsideCwd: false, kind: 'edit', edits: [] }], '/a', 1)], [null, null])

      // 返回按钮回到列表；列表态 Esc 直接关闭并把焦点还给「全部」
      await actClick(fileBtn('Back to file list'))
      assert.ok(viewer.querySelector('.turn-touched-viewer-list') !== null && viewer.querySelector('.turn-touched-viewer-pos') === null)
      await actKey(viewer, 'Escape')
      await flushMacrotask()
      assert.ok(viewerEl() === null)
      assert.equal(allBtn.getAttribute('aria-expanded'), 'false')
      assert.ok(document.activeElement === allBtn)

      // 由列表钻入的详情按 Esc 先回列表，再按一次才关闭
      await actClick(allBtn)
      await actClick(viewerEl()!.querySelectorAll<HTMLButtonElement>('.turn-touched-viewer-row')[2]!)
      assert.ok(viewerEl()!.querySelector('.turn-touched-viewer-detail') !== null)
      await actKey(viewerEl()!, 'Escape')
      assert.ok(viewerEl() !== null && viewerEl()!.querySelector('.turn-touched-viewer-list') !== null)
      await actKey(viewerEl()!, 'Escape')
      await flushMacrotask()
      assert.ok(viewerEl() === null)

      // 时间线 chip 直达详情：Esc 一步直关并回焦 chip；「返回文件列表」按钮仍可回到列表
      await actClick(chips[0]!)
      const direct = viewerEl()!
      assert.match(direct.textContent ?? '', /change-0/)
      assert.equal(chips[0]!.getAttribute('aria-expanded'), 'true')
      await actKey(direct, 'Escape')
      await flushMacrotask()
      assert.ok(viewerEl() === null)
      assert.ok(document.activeElement === chips[0]!)
      await actClick(chips[0]!)
      await actClick(viewerEl()!.querySelector<HTMLButtonElement>('button[aria-label="Back to file list"]')!)
      assert.ok(viewerEl()!.querySelector('.turn-touched-viewer-list') !== null)
      await actClick(viewerEl()!.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!)
      await flushMacrotask()
      assert.ok(viewerEl() === null)

      // 普通点击「打开文件」不传 mode 且预览保持打开（宿主文件弹窗叠于其上，关闭后仍回到 diff）；Shift 单击固定标签页并收起预览
      await actClick(chips[0]!)
      const directView = viewerEl()!
      const openFileButton = buttonByText(directView, /^Open file$/)!
      await actClick(openFileButton)
      await waitForCondition(() => fileCalls.length === 1)
      const { source: fileSource, onPromote: normalPromote, ...fileRequest } = fileCalls[0]!
      assert.ok(fileSource === openFileButton && typeof normalPromote === 'function')
      assert.deepEqual(fileRequest, { conversationId: 12, path: 'packages/ui/src/primitives/roving-nav.ts', startLine: 1 })
      assert.ok(viewerEl() !== null)
      await actClick(buttonByText(directView, /^Open file$/), { shiftKey: true })
      await waitForCondition(() => fileCalls.length === 2)
      const { source: pinnedSource, onPromote: pinnedPromote, ...pinnedRequest } = fileCalls[1]!
      assert.ok(pinnedSource === openFileButton && typeof pinnedPromote === 'function')
      assert.deepEqual(pinnedRequest, { conversationId: 12, path: 'packages/ui/src/primitives/roving-nav.ts', startLine: 1, mode: 'pinned' })
      assert.ok(viewerEl() === null)
      assert.equal(chips[0]!.getAttribute('aria-expanded'), 'false')

      // 关闭按钮收起直达详情并把焦点还给触发它的 chip
      await actClick(chips[1]!)
      await actClick(viewerEl()!.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!)
      await flushMacrotask()
      assert.ok(viewerEl() === null)
      assert.ok(document.activeElement === chips[1]!)

      // 「查看变更」：详情态带文件、列表态不带文件，均保持本回合范围并先收起弹窗
      await actClick(chips[1]!)
      await actClick(buttonByText(viewerEl()!, /^View changes$/))
      assert.ok(viewerEl() === null)
      assert.deepEqual(workbenchCalls[0], { tab: 'plugin:builtin:changes/changes', conversationId: 12, params: { scope: 'turn', turnEntryId: '1201', file: 'packages/ui/src/index.ts' } })
      await actClick(allBtn)
      await actClick(buttonByText(viewerEl()!, /^View changes$/))
      assert.ok(viewerEl() === null)
      assert.deepEqual(workbenchCalls[1], { tab: 'plugin:builtin:changes/changes', conversationId: 12, params: { scope: 'turn', turnEntryId: '1201' } })
    })
  })

  // 单文件回合：无「全部」入口，chip 直达详情且无翻页控件
  const singleStore = touchedFileWorkbench([])
  const singleTurn: Parameters<typeof AssistantTurnView>[0]['turn'] = {
    kind: 'assistant', key: 'turn:single', entryIds: [1301], live: false,
    segments: [{ kind: 'step-group', key: 'g-single', stepCount: 1, steps: [{ kind: 'tool', tool: trace({ key: 'tool:e0', toolName: 'edit', input: { path: 'src/a.ts' }, presentationMeta: { ...validEditMeta([{ kind: 'add', newLine: 1, text: 'solo' }]), path: 'src/a.ts' } }) }] }],
  }
  await withStoreRoot(singleStore, e(AssistantTurnView, { turn: singleTurn, conversation: conv, onForkFromHere: async () => {} }), async ({ host }) => {
    assert.ok(host.querySelector('.turn-touched-head-all-btn') === null)
    const chip = host.querySelector<HTMLButtonElement>('button.turn-touched-file-chip')!
    await actClick(chip)
    const viewer = viewerEl()!
    assert.match(viewer.textContent ?? '', /solo/)
    assert.ok(viewer.querySelector('.turn-touched-viewer-pos') === null && viewer.querySelector('button[aria-label="Back to file list"]') === null)
    await actKey(viewer, 'ArrowRight')
    assert.ok(viewerEl() !== null)
    await actKey(viewer, 'Escape')
    await flushMacrotask()
    assert.ok(document.activeElement === chip)
  })
})

test('TurnTouchedFilesBar：紧凑容器 MobileSheet 列表/详情往返与 CloseWatcher 返回手势', async () => {
  const workbenchCalls: Array<{ tab?: string; conversationId?: number; params?: Record<string, unknown> }> = []
  const store = touchedFileWorkbench(workbenchCalls)
  const conv = makeConversation({ id: 12, status: 'idle', cwd: '/repo' })
  const paths = [
    '/repo/packages/ui/src/primitives/roving-nav.ts',
    '/repo/packages/ui/src/index.ts',
    '/repo/packages/web/src/index.ts',
    '/repo/packages/ui/src/primitives/use-disclosure.ts',
    '/repo/packages/ui/src/primitives/TimelineRow.tsx',
    '/repo/packages/ui/src/primitives/ExecutionCard.tsx',
    '/repo/packages/web/src/conversation/AssistantTurn.tsx',
    '/repo/packages/web/src/styles/timeline.css',
  ]
  const multiTurn: Parameters<typeof AssistantTurnView>[0]['turn'] = {
    kind: 'assistant', key: 'turn:multi-compact', entryIds: [1201], live: false,
    segments: [
      {
        kind: 'step-group', key: 'g-multi', stepCount: paths.length,
        steps: paths.map((p, idx) => ({
          kind: 'tool',
          tool: trace({
            key: `tool:e${idx}`, toolName: 'edit', input: { path: p },
            presentationMeta: { ...validEditMeta([{ kind: 'add', newLine: 1, text: `change-${idx}` }]), path: p },
          }),
        })),
      },
      { kind: 'text', key: 't-multi', text: 'Done.' },
    ],
  }
  const sheetEl = () => document.querySelector<HTMLElement>('.turn-touched-sheet[role="dialog"]')

  await withStoreRoot(store, e(AssistantTurnView, { turn: multiTurn, conversation: conv, onForkFromHere: async () => {} }), async ({ host }) => {
    const wrap = host.querySelector<HTMLDivElement>('.turn-touched-files-wrap')!
    const chips = [...host.querySelectorAll<HTMLButtonElement>('button.turn-touched-file-chip')]
    const allBtn = host.querySelector<HTMLButtonElement>('.turn-touched-head-all-btn')!
    Object.defineProperty(wrap, 'clientWidth', { configurable: true, value: 390 })

    // 窄容器：点击「全部」打开 MobileSheet（而非居中 ModalDialog），列出全部 8 个文件（主文件名 + 目录副行）
    await actClick(allBtn)
    let sheet = sheetEl()
    assert.ok(sheet !== null)
    const rows = [...sheet.querySelectorAll<HTMLButtonElement>('.turn-touched-viewer-row')]
    assert.equal(rows.length, 8)
    assert.equal(rows[1]!.querySelector('.turn-touched-viewer-row-name')?.textContent, 'index.ts')
    assert.equal(rows[1]!.querySelector('.turn-touched-viewer-row-dir')?.textContent, 'packages/ui/src')

    // 点击文件行原地切入单文件 diff 详情（带翻页控件），返回按钮回到列表
    await actClick(rows[1]!)
    assert.ok(sheet.querySelector('.turn-touched-viewer-detail') !== null)
    assert.match(sheet.textContent ?? '', /change-1/)
    assert.equal(sheet.querySelector('.turn-touched-viewer-pos')?.textContent, '2/8')
    await actClick(sheet.querySelector<HTMLButtonElement>('button[aria-label="Next file"]')!)
    assert.equal(sheet.querySelector('.turn-touched-viewer-pos')?.textContent, '3/8')
    const backBtn = sheet.querySelector<HTMLButtonElement>('button[aria-label="Back to file list"]')!
    await actClick(backBtn)
    assert.ok(sheet.querySelector('.turn-touched-viewer-list') !== null)

    // 详情态按 Esc 返回列表而非关闭抽屉
    await actClick(sheet.querySelectorAll<HTMLButtonElement>('.turn-touched-viewer-row')[2]!)
    assert.ok(sheet.querySelector('.turn-touched-viewer-detail') !== null)
    await actKey(sheet, 'Escape')
    assert.ok(sheetEl() !== null)
    assert.ok(sheet.querySelector('.turn-touched-viewer-list') !== null)

    // 从列表点 View changes 关闭抽屉并跳转变更检查器
    await actClick(sheet.querySelector<HTMLButtonElement>('button[aria-label="View changes"]')!)
    assert.ok(sheetEl() === null)
    assert.deepEqual(workbenchCalls[0], { tab: 'plugin:builtin:changes/changes', conversationId: 12, params: { scope: 'turn', turnEntryId: '1201' } })

    // 窄容器直接点文件 chip：打开 MobileSheet 直达该文件 diff（而非居中弹窗或拉长时间线），左右键同样翻页
    await actClick(chips[0]!)
    const directSheet = sheetEl()
    assert.ok(directSheet !== null)
    assert.ok(host.querySelector('.turn-touched-diff-panel') === null && document.querySelector('.turn-touched-viewer-modal') === null)
    assert.match(directSheet.textContent ?? '', /change-0/)
    await actKey(directSheet, 'ArrowRight')
    assert.equal(directSheet.querySelector('.turn-touched-viewer-pos')?.textContent, '2/8')
    await actClick(directSheet.querySelector<HTMLButtonElement>('button[aria-label="View changes"]')!)
    assert.ok(sheetEl() === null)
    assert.deepEqual(workbenchCalls[1], { tab: 'plugin:builtin:changes/changes', conversationId: 12, params: { scope: 'turn', turnEntryId: '1201', file: 'packages/ui/src/index.ts' } })

    // CloseWatcher 返回手势：列表钻入详情退两步，时间线 chip 直达一步直关
    const origCloseWatcher = (window as unknown as { CloseWatcher?: unknown }).CloseWatcher
    const watchers: Array<{ destroyed: boolean; fireClose: () => void }> = []
    class FakeCloseWatcher {
      oncancel: ((ev: Event) => void) | null = null
      onclose: ((ev: Event) => void) | null = null
      destroyed = false
      private listeners = new Set<(ev: Event) => void>()
      constructor() { watchers.push(this) }
      addEventListener(type: 'cancel' | 'close', fn: (ev: Event) => void) { if (type === 'close') this.listeners.add(fn) }
      removeEventListener(type: 'cancel' | 'close', fn: (ev: Event) => void) { if (type === 'close') this.listeners.delete(fn) }
      destroy() { this.destroyed = true; this.listeners.clear() }
      close() { this.fireClose() }
      fireClose() {
        if (this.destroyed) return
        const ev = new Event('close')
        const fns = [...this.listeners]
        this.destroy()
        this.onclose?.(ev)
        for (const fn of fns) fn(ev)
      }
    }
    const activeWatchers = () => watchers.filter((w) => !w.destroyed)
    Object.defineProperty(window, 'CloseWatcher', { configurable: true, writable: true, value: FakeCloseWatcher })
    const mm = mockMatchMedia((query) => query.includes('max-width'))
    try {
      // Path A: 全部 -> 文件详情 -> 第一次返回列表 -> 第二次关抽屉（共享单个 LIFO CloseWatcher）
      await actClick(allBtn)
      assert.equal(activeWatchers().length, 1)
      const sheetA = sheetEl()!
      await actClick(sheetA.querySelectorAll<HTMLButtonElement>('.turn-touched-viewer-row')[1]!)
      assert.ok(sheetA.querySelector('.turn-touched-viewer-detail') !== null)
      assert.equal(activeWatchers().length, 1)
      await act(async () => { activeWatchers()[0]!.fireClose(); await flushMacrotask(0) })
      assert.ok(sheetEl() !== null)
      assert.ok(sheetA.querySelector('.turn-touched-viewer-list') !== null)
      assert.equal(activeWatchers().length, 1)
      await act(async () => { activeWatchers()[0]!.fireClose(); await flushMacrotask(0) })
      assert.ok(sheetEl() === null)
      assert.equal(activeWatchers().length, 0)

      // Path B: 时间线文件 chip 直达 diff -> 一次返回直接关抽屉
      await actClick(chips[0]!)
      assert.ok(document.querySelector('.turn-touched-viewer-detail') !== null)
      assert.equal(activeWatchers().length, 1)
      await act(async () => { activeWatchers()[0]!.fireClose(); await flushMacrotask(0) })
      assert.ok(sheetEl() === null)
      assert.equal(activeWatchers().length, 0)

      // Path C: 直达 diff -> 点 ‹ 回列表 -> 再选文件 -> 恢复先回列表再关抽屉
      await actClick(chips[0]!)
      const sheetC = sheetEl()!
      await actClick(sheetC.querySelector<HTMLButtonElement>('button[aria-label="Back to file list"]')!)
      await actClick(sheetC.querySelectorAll<HTMLButtonElement>('.turn-touched-viewer-row')[2]!)
      assert.equal(activeWatchers().length, 1)
      await act(async () => { activeWatchers()[0]!.fireClose(); await flushMacrotask(0) })
      assert.ok(sheetC.querySelector('.turn-touched-viewer-list') !== null)
      assert.equal(activeWatchers().length, 1)
      await act(async () => { activeWatchers()[0]!.fireClose(); await flushMacrotask(0) })
      assert.ok(sheetEl() === null)
      assert.equal(activeWatchers().length, 0)
    } finally {
      if (origCloseWatcher === undefined) delete (window as unknown as { CloseWatcher?: unknown }).CloseWatcher
      else Object.defineProperty(window, 'CloseWatcher', { configurable: true, writable: true, value: origCloseWatcher })
      mm.restore()
    }
  })
})

test.each([false, true])('StepGroup/TraceRow：步骤详情支持上下步切换、关闭回焦与独立工具行（窄栏 %s）', async (compact) => {
  const detailClass = compact ? 'helmx-mobile-sheet' : 'helmx-modal-lg'
  const store = makeTestStore({ locale: 'en' })
  const steps: Parameters<typeof StepGroup>[0]['steps'] = [
    { kind: 'thinking', thinking: { key: 'th:1', text: 'Analyze root cause carefully.', active: false } },
    { kind: 'tool', tool: trace({ key: 't:bash1', toolName: 'bash', input: { command: 'pnpm verify' }, resultText: 'all checks passed', status: 'done', durationMs: 1200 }) },
    { kind: 'tool', tool: trace({ key: 't:bash2', toolName: 'bash', input: { command: 'exit 1' }, resultText: 'boom error', status: 'error', isError: true, durationMs: 300 }) },
  ]

  await withStoreRoot(store, e(StepGroup, { steps, active: false, autoOpen: true, conversationId: 15 }), async ({ host }) => {
    const groupEl = host.querySelector<HTMLElement>('.trace-process-group')!
    for (const row of groupEl.querySelectorAll('.helmx-timeline-row-container')) Object.defineProperty(row, 'clientWidth', { configurable: true, value: compact ? 390 : 800 })

    const rowButtons = [...groupEl.querySelectorAll<HTMLButtonElement>('.trace-group-steps button.helmx-timeline-row-body')]
    assert.equal(rowButtons.length, 3)

    // 点击思考步骤打开 MobileSheet，原地不插入嵌套展开体
    await actClick(rowButtons[0]!)
    const sheet = findDetail()!
    assert.ok(sheet?.classList.contains(detailClass) && groupEl.querySelector('.trace-expanded-body') === null)
    assert.match(sheet.textContent ?? '', /Analyze root cause carefully/)
    assert.equal(sheet.querySelector('.helmx-timeline-detail-position')?.textContent, '1/3')
    assert.equal(sheet.querySelector('button[aria-label="Previous step"]')?.getAttribute('aria-disabled'), 'true')

    // 方向键翻阅与顶栏按钮共用步骤顺序。
    await actKey(sheet, 'ArrowRight')
    assert.equal(sheet.querySelector('.helmx-timeline-detail-position')?.textContent, '2/3')
    assert.match(sheet.textContent ?? '', /all checks passed/)

    // 切到下一步（失败 bash）：仅左侧红叉染红，标题不整行染红
    await actClick(sheet.querySelector<HTMLButtonElement>('button[aria-label="Next step"]')!)
    assert.equal(sheet.querySelector('.helmx-timeline-detail-position')?.textContent, '3/3')
    assert.equal(sheet.querySelector('button[aria-label="Next step"]')?.getAttribute('aria-disabled'), 'true')
    assert.ok(sheet.querySelector('.trace-detail-icon-err') !== null)
    assert.match(sheet.textContent ?? '', /boom error/)

    const copyCommand = sheet.querySelector<HTMLButtonElement>('.trace-cmd-head button')!
    await act(async () => { copyCommand.focus() })
    await actKey(copyCommand, 'ArrowLeft')
    assert.match(sheet.textContent ?? '', /all checks passed/)
    assert.ok(document.activeElement === sheet.querySelector('.helmx-timeline-detail-content'))
    await actKey(sheet, 'Escape')
    await waitForCondition(() => document.activeElement === rowButtons[0])
    assert.ok(findDetail() === null)
  })

  // 单思考 StepGroup：点击根节点直达 MobileSheet
  const singleSteps: Parameters<typeof StepGroup>[0]['steps'] = [
    { kind: 'thinking', thinking: { key: 'th:single', text: 'Solo reasoning trace.', active: false } },
  ]
  await withStoreRoot(store, e(StepGroup, { steps: singleSteps, active: false, conversationId: 16 }), async ({ host }) => {
    const groupEl = host.querySelector<HTMLElement>('.trace-process-group')!
    Object.defineProperty(groupEl.querySelector('.helmx-timeline-row-container'), 'clientWidth', { configurable: true, value: compact ? 380 : 800 })
    const rootBtn = groupEl.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
    await actClick(rootBtn)
    const sheet = findDetail()!
    assert.ok(sheet?.classList.contains(detailClass) && groupEl.querySelector('.thinking-expanded-body') === null)
    assert.ok(sheet.querySelector('.helmx-timeline-detail-position') === null)
    assert.match(sheet.textContent ?? '', /Solo reasoning trace/)
    await actClick(sheet.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!)
    assert.ok(findDetail() === null)
  })

  // 独立 TraceRow（非 StepGroup 内）：紧凑态同样弹出 MobileSheet
  await withStoreRoot(store, e(TraceRow, { tool: trace({ key: 't:solo', toolName: 'read', input: { path: 'src/a.ts' }, resultText: 'const x = 1', status: 'done' }), conversationId: 17 }), async ({ host }) => {
    const rowEl = host.firstElementChild as HTMLElement
    Object.defineProperty(rowEl.querySelector('.helmx-timeline-row-container'), 'clientWidth', { configurable: true, value: compact ? 360 : 800 })
    await actClick(rowEl.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!)
    const sheet = findDetail()!
    assert.ok(sheet?.classList.contains(detailClass) && rowEl.querySelector('.trace-expanded-body') === null)
    assert.match(sheet.textContent ?? '', /const x = 1/)
    await actClick(sheet.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!)
    assert.ok(findDetail() === null)
  })
})
