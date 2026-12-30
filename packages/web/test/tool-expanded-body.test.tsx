/**
 * 宿主内置工具展开体与 TraceRow / TurnProcess / ConversationTimeline 端到端回归（happy-dom）。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { deferred } from '@helmx/test-kit'
import { act, createElement as e, memo, type ReactElement } from 'react'
import type { ConversationEntry, ConversationLive, ToolDetailProps, ToolViewProps } from '@helmx/protocol'
import type { StepFixture } from './helpers/timeline-fixture.js'
import type { ToolTrace } from '../src/conversation/timeline-model.js'
import { resetServerClock } from '../src/lib/server-clock.js'
import {
  actClick,
  actKey,
  buttonByText,
  flushMacrotask,
  mockMatchMedia,
  waitForCondition,
  withMockClipboard,
  withMountedRoot,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
import { actHover } from './helpers/dom-interactions.js'
import { makeConversation, makePlugin, makeTestStore, stubStoreActions } from './helpers/fixtures.js'
import { assistantEntry, humanEntry, toolCall, toolRes } from './helpers/timeline-entries.js'
import { readHostStyles } from './helpers/host-styles.js'
import { withFetchStub } from './helpers/fetch-stub.js'

const { HostStoreProviders, withStoreRoot } = await import('./helpers/host-store.js')
const { resetPluginClientCache, seedPluginClientModule } = await import('../src/lib/plugin-client.js')
const { useTimelineToolCalls } = await import('@helmx/plugin-client')
const { StatusLight, TimelineRow, TimelineRowAction } = await import('@helmx/ui')
const { TimelineFixture: ConversationTimeline } = await import('./helpers/timeline-fixture.js')
const { ToolExpandedBody } = await import('../src/conversation/ToolExpandedBody.js')
const { ProcessFixture } = await import('./helpers/timeline-fixture.js')
const { TraceRowFixture: TraceRow } = await import('./helpers/timeline-fixture.js')
const { ConversationActivityLine } = await import('../src/conversation/ConversationActivityLine.js')
const { AssistantFixture: AssistantTurnView } = await import('./helpers/timeline-fixture.js')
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
    for (const command of ["rg 'cookie|TOKEN|authToken' src", 'run --token demo', 'run --token {{HX_API_KEY_1234abcd}}', 'run --token [REDACTED]']) {
      await publish({ ...baseLive, tools: [{ callId: 'c2', toolName: 'bash', input: { command }, status: 'running' }] })
      assert.equal(body(), command)
      assert.ok(line().getAttribute('title')?.includes(command))
    }
    await withStoreRoot(activityStore, e(ConversationActivityLine, { conversationId: 45, status: 'working', maxLines: 3 }), async ({ host }) => {
      await publish({ ...baseLive, thinking: 'First pass', tools: [read] })
      const thought = host.querySelector('.conv-activity-line[data-activity="thinking"]')!
      assert.ok(thought.querySelector('.lucide-check') && !thought.querySelector('.spin-slow'))
      assert.ok(!thought.textContent?.includes('First pass'))
      assert.equal(body(), '/repo/config.ts')
      await publish({ ...baseLive, tools: [{ ...read, status: 'done' }, {
        callId: 'c2', toolName: 'bash', input: { command: 'cd /repo && pnpm typecheck' }, status: 'running', result: 'Loading…\nChecking 1/3\nChecking 2/3',
      }] })
      assert.equal(body(), 'pnpm typecheck')
      assert.deepEqual(Array.from(host.querySelectorAll('.conv-activity-text'), row => row.textContent), ['pnpm typecheck', 'Checking 1/3', 'Checking 2/3'])
      assert.ok(!host.querySelector('button'))
    })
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
    openArtifactPreview: (o) => { modalCalls.push({ kind: 'artifact', artifactId: o.artifactId }) },
    openFilePreview: () => { modalCalls.push({ kind: 'file' }) },
  },
})

const bodyUi = (tool: Partial<ToolTrace>) => e(HostStoreProviders, { value: store }, e(ToolExpandedBody, { tool: trace(tool), conversationId: 1 }))
const rowUi = (tool: Partial<ToolTrace>) => e(HostStoreProviders, { value: store }, e(TraceRow, { tool: trace(tool), conversationId: 1 }))
const processUi = (steps: StepFixture[], active = false) => e(HostStoreProviders, { value: store }, e(ProcessFixture, { steps, active, conversationId: 1 }))
const findDetail = () => document.querySelector<HTMLElement>('.helmx-timeline-detail[role="dialog"]')
const closeDetail = () => actClick(findDetail()?.querySelector('button[aria-label="Close"]'))
const trace = (overrides: Partial<ToolTrace> = {}): ToolTrace => ({ key: 't1', toolName: 'bash', status: 'done', isError: false, ...overrides })
function expectText(scope: Element, ...patterns: RegExp[]) {
  for (const pattern of patterns) assert.match(scope.textContent ?? '', pattern)
}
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

async function withHostStyles<T>(el: ReactElement, fn: (m: MountedDomRoot) => Promise<T>): Promise<T> {
  const style = document.createElement('style')
  style.textContent = readHostStyles()
  document.head.appendChild(style)
  try { return await withMountedRoot(el, fn) } finally { style.remove() }
}

const SUMMARY_BTN_SEL = '[data-process-toggle="shell"]'

test('edit：pending/batch、applied diff+word highlight、artifact 入口、服务端截断与展开折叠', async () => {
  const baseInput = { path: '/a.ts', oldText: 'const a = 1\nrest', newText: 'const a = 2\nrest' }
  await withMountedRoot(bodyUi({ toolName: 'edit', status: 'running', input: baseInput }), async ({ host, rerender }) => {
    assert.match(host.textContent ?? '', /Pending change hunks/)
    assert.equal(host.querySelectorAll('.trace-diff-num').length, 0)
    assert.ok(host.querySelector('.trace-diff-pending') && host.textContent?.includes('−') && host.textContent?.includes('+'))

    // batch edits
    await rerender(bodyUi({ toolName: 'edit', status: 'running', input: { path: '/batch.ts', edits: [{ oldText: 'const a = 1', newText: 'const a = 2' }, { oldText: 'const b = 10', newText: 'const b = 20' }] } }))
    expectText(host, /Pending change hunks/, /const b = 20/)

    await rerender(bodyUi({ toolName: 'edit', status: 'running', input: { path: '/batch.ts', edits: [
      { after: 3, text: 'const name = 1' }, { start: 11, end: 15, newText: '' }, { oldText: 'first', newText: 'second' },
    ] } }))
    expectText(host, /Insert after line 3/, /Delete lines 11–15/, /first → second/)
    assert.ok(host.querySelector('.trace-diff') === null)

    // applied diff + word-level highlight + artifact button
    modalCalls.length = 0
    await rerender(bodyUi({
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
    }))
    expectText(host, /Applied diff/, /\/abs\/x\.ts/)
    assert.ok([...host.querySelectorAll('.trace-diff-num')].map((n) => n.textContent).includes('10'))
    assert.ok(host.querySelector('.trace-diff-row-remove') && host.querySelector('.trace-diff-row-add') && host.querySelector('.trace-diff-row-context'))
    assert.ok(host.querySelector('.trace-diff-pending') === null && host.querySelector('.callout-error') === null)
    assert.ok(host.querySelector('.trace-diff-word-remove') && host.querySelector('.trace-diff-content .trace-diff-word-add')?.textContent?.includes('2'))
    assert.equal(host.querySelector('.trace-diff-row-remove .trace-diff-content')?.textContent, '−  const a = 1')
    assert.equal(host.querySelector('.trace-diff-row-add .trace-diff-content')?.textContent, '+  const a = 2')

    // explicit noop (replaced: false): no diff block, honest "file untouched" note, artifact entry kept
    await rerender(bodyUi({
      toolName: 'edit', status: 'done', input: { path: '/a.ts', oldText: 'same', newText: 'same', artifact: true },
      presentationMeta: { path: '/abs/x.ts', nodeId: 'local', replaced: false, diff: { rows: [], addedLines: 0, removedLines: 0, truncated: false }, artifactId: 'art-edit-1' },
      artifactRef: 'art-edit-1',
    }))
    expectText(host, /No changes \(file untouched\)/, /nothing was written/)
    assert.ok(host.querySelector('.trace-diff') === null && host.querySelector('.callout-error') === null)

    const artBtn = buttonByText(host, /^Open full artifact$/)
    assert.equal(artBtn.title, 'art-edit-1')
    assert.equal(artBtn.classList.contains('btn-inline'), true)
    await actClick(artBtn)
    assert.deepEqual(modalCalls[0], { kind: 'artifact', artifactId: 'art-edit-1' })

    // server truncation + expand/collapse
    const rows = Array.from({ length: 40 }, (_, i) => i % 2 === 0 ? { kind: 'remove', oldLine: i + 1, text: `old ${i}` } : { kind: 'add', newLine: i, text: `new ${i}` })
    await rerender(bodyUi({ toolName: 'edit', input: { path: '/a.ts', oldText: 'x', newText: 'y' }, presentationMeta: validEditMeta(rows, true) }))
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
  await withMountedRoot(bodyUi({
    toolName: 'edit', status: 'error', isError: true, input: { path: '/a.ts', oldText: 'x', newText: 'y' },
    resultText: 'edit_failed: oldText 在 /a.ts 中出现 2 次（需唯一匹配）',
    presentationMeta: validEditMeta([{ kind: 'add', newLine: 1, text: '伪造' }]),
  }), async ({ host, rerender }) => {
    expectText(host, /edit_failed: oldText 在 \/a\.ts 中出现 2 次/, /Requested change hunks \(execution failed; file state undetermined\)/)
    assert.doesNotMatch(host.textContent ?? '', /Applied diff/)
    assert.ok(host.querySelector('.trace-diff-num') === null && host.textContent?.includes('/a.ts'))

    // missing/invalid meta -> explicit diagnostic + raw expanded
    await rerender(bodyUi({
      toolName: 'edit', input: { path: '/a.ts', oldText: 'x', newText: 'y' },
      presentationMeta: { path: '/a.ts', nodeId: 'local', replaced: true }, resultText: 'edit_ok: /a.ts（节点 local）',
    }))
    assert.match(host.textContent ?? '', /missing or invalid/)
    assert.ok(host.querySelector('.trace-diff') === null)
    assert.equal(host.querySelector('.trace-raw .btn-inline')?.getAttribute('aria-expanded'), 'true')
    expectText(host, /"oldText": "x"/, /edit_ok: \/a\.ts/)

    // unknown status
    await rerender(bodyUi({ toolName: 'edit', status: 'unknown', input: { path: '/a.ts', oldText: 'x', newText: 'y' } }))
    assert.match(host.textContent ?? '', /Result unknown/)
    assert.doesNotMatch(host.textContent ?? '', /Pending change hunks|Applied diff/)

    // oversized input (fresh key resets raw toggle state)
    await rerender(bodyUi({ key: 't-big', toolName: 'edit', status: 'running', input: { path: '/big.txt', oldText: 'x'.repeat(70_000), newText: 'y' } }))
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
    await withMountedRoot(bodyUi({ toolName: 'write', status: 'running', input: { path: '/s/a.ts', content } }), async ({ host, rerender }) => {
      assert.match(host.textContent ?? '', /Pending write/)
      assert.equal(preLineCount(host, '.trace-code-sec pre'), 12)
      const expand = buttonByText(host, 'Expand all')
      assert.match(expand.textContent ?? '', /Expand all \(20 lines\)/)
      await actClick(expand)
      assert.equal(preLineCount(host, '.trace-code-sec pre'), 20)
      await actClick(buttonByText(host, 'Copy source'))
      assert.equal(clip.lastText(), content)

      await rerender(bodyUi({ toolName: 'write', status: 'error', isError: true, input: { path: '/s/a.ts', content: 'x' }, resultText: 'write_failed: node_offline: 节点 n1 离线' }))
      expectText(host, /Write content \(execution failed\)/, /write_failed/)
      await rerender(bodyUi({ toolName: 'write', input: { path: '/s/a.ts', content: 'x' }, presentationMeta: { path: '/s/a.ts', nodeId: 'local', bytesWritten: 1024 } }))
      expectText(host, /Write content/, /wrote 1\.0 KiB/)

      // read: spill artifact / truncated spill / code / image / unsupported image
      const read = (path: string, props: Partial<ToolTrace>) => rerender(bodyUi({
        toolName: 'read', input: { path }, ...props,
        presentationMeta: { path: `/abs/${path}`, nodeId: 'local', ...props.presentationMeta },
      }))
      const spillText = 'head line\n…[输出超长，已截断…]\n[Artifact] id=abc-1 path=x（调用工具 read_artifact 获取全文）'
      await read('src/big.log', { resultText: spillText, artifactRef: 'abc-1' })
      expectText(host, /with artifact references/, /Showing a head preview only; full content is saved as an artifact\./)
      assert.ok(host.querySelector('.trace-code-sec') === null)
      modalCalls.length = 0
      const readArt = buttonByText(host, /^Open full artifact$/)
      assert.equal(readArt.title, 'abc-1')
      await actClick(readArt)
      assert.equal(modalCalls[0]?.artifactId, 'abc-1')

      await read('src/big.log', { resultText: spillText, resultTruncation: { truncated: true, totalLines: 120 }, resultEntryId: 42, artifactRef: 'abc-1' })
      assert.match(host.textContent ?? '', /Output too long; full content saved as an artifact — showing a short preview/)
      assert.doesNotMatch(host.textContent ?? '', /Showing a head preview only/)

      await read('src/x.py', { resultText: 'print("hi")\n' })
      assert.match(host.textContent ?? '', /Read result/)
      assert.equal(preLineCount(host, '.trace-code-sec pre'), 1)

      await read('diagram.png', { resultText: '[image: image/png]', resultTruncation: { truncated: true, totalChars: 4096, totalLines: 1 }, presentationMeta: { mimeType: 'image/png' } })
      expectText(host, /Image attachment/, /image\/png/)
      assert.doesNotMatch(host.textContent ?? '', /Expand full text/)
      assert.ok(host.querySelector('.trace-code-sec') === null)

      await read('diagram.png', { presentationMeta: { imageUnsupportedByModel: 'text-only-1' } })
      assert.match(host.textContent ?? '', /text-only-1/)

      // bash: tail 8 lines, expand, copy command, running no output, synthetic empty vs real newline, timeout+cwd
      const output = Array.from({ length: 20 }, (_, i) => `out ${i + 1}`).join('\n')
      await rerender(bodyUi({ toolName: 'bash', input: { command: 'pnpm test --filter @helmx/web' }, resultText: output, presentationMeta: { ok: false, exitCode: 2, timedOut: false } }))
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

      const command = 'run --token ' + 'example-value'
      const metadataValue = 'fixture-value'
      await rerender(bodyUi({ toolName: 'bash', input: { command }, presentationMeta: { nested: { authToken: metadataValue } } }))
      assert.equal(host.querySelector('.trace-cmd-head code')?.textContent, command)
      const copyCommand = host.querySelector<HTMLButtonElement>('.trace-cmd-head button')!
      assert.equal(copyCommand.disabled, false)
      await actClick(copyCommand)
      assert.equal(clip.lastText(), command)
      await actClick(host.querySelector('.trace-raw .btn-inline'))
      expectText(host, /example-value/, /fixture-value/)
      assert.equal(buttonByText(host, 'Copy input JSON').disabled, false)
      assert.equal(buttonByText(host, 'Copy presentation metadata').disabled, false)
      await actClick(host.querySelector('.trace-raw .btn-inline'))

      for (const value of ['{{HX_API_KEY_1234abcd}}', '[REDACTED]']) {
        const maskedCommand = `run --token ${value}`
        await rerender(bodyUi({ toolName: 'bash', input: { command: maskedCommand, apiKey: value }, resultText: `Loaded ${value}` }))
        assert.equal(host.querySelector('.trace-cmd-head code')?.textContent, maskedCommand)
        assert.ok(host.textContent?.includes(`Loaded ${value}`))
        await actClick(host.querySelector('.trace-cmd-head button'))
        assert.equal(clip.lastText(), maskedCommand)
        await actClick(host.querySelector('.trace-raw .btn-inline'))
        assert.ok(host.textContent?.includes(`"apiKey": "${value}"`))
        await actClick(buttonByText(host, 'Copy input JSON'))
        assert.equal(clip.lastText(), JSON.stringify({ command: maskedCommand, apiKey: value }, null, 2))
        await actClick(host.querySelector('.trace-raw .btn-inline'))
      }

      await rerender(bodyUi({ toolName: 'bash', status: 'running', input: { command: 'sleep 1' } }))
      assert.match(host.textContent ?? '', /Executing; no output yet/)

      const exit7 = (command: string, suffix: string, meta = {}) => trace({
        status: 'error', isError: true, input: { command }, resultText: `[exit code 7 (no output)]${suffix}`,
        presentationMeta: { ok: false, exitCode: 7, timedOut: false, ...meta },
      })
      const synthetic = exit7('exit 7', '', { nodeId: 'local', cwd: '/repo' })
      assert.deepEqual([bashBodyData(synthetic).output, bashBodyData(synthetic).exitCode], [undefined, 7])
      await rerender(bodyUi(synthetic))
      expectText(host, /Exit code 7\(non-zero\)/, /\(no output\)/)
      assert.equal(host.querySelectorAll('pre').length, 0)
      assert.equal([...host.querySelectorAll('button')].some((b) => b.textContent?.includes('Copy output')), false)
      await actClick(host.querySelector('.trace-raw .btn-inline'))
      assert.match(host.textContent ?? '', /\[exit code 7 \(no output\)\]/)

      const realNl = exit7('echo x; exit 7', '\n')
      assert.equal(bashBodyData(realNl).output, '[exit code 7 (no output)]\n')
      await rerender(bodyUi(realNl))
      assert.ok(host.querySelectorAll('.code-block-pre').length > 0)

      await rerender(bodyUi({ toolName: 'bash', status: 'error', isError: true, input: { command: 'sleep 10' }, resultText: 'timed out output', presentationMeta: { ok: false, exitCode: 124, timedOut: true, cwd: '/repo/app' } }))
      const metaText = host.querySelector('.trace-tool-meta-row')?.textContent ?? ''
      assert.match(metaText, /Exit code 124\(non-zero\)/)
      assert.match(metaText, /Timed out/)
      assert.match(metaText, /Directory: \/repo\/app/)
      assert.ok(host.querySelector('.trace-error-pre') !== null)

      // generic KV + raw expand + prototype-key safety
      await rerender(bodyUi({ toolName: 'gate', input: { question: '是否继续部署？', options: ['继续', '终止'], context: 'step1\nstep2' }, resultText: 'approved', presentationMeta: { decision: '继续' } }))
      assert.ok(host.querySelector('.trace-kv') && host.textContent?.includes('是否继续部署？'))
      const rawBtn = host.querySelector<HTMLElement>('.trace-raw .btn-inline')!
      if (rawBtn.getAttribute('aria-expanded') === 'false') await actClick(rawBtn)
      expectText(host, /"question": "是否继续部署？"/, /"decision": "继续"/, /approved/)

      for (const toolName of ['toString', 'constructor', '__proto__']) {
        await rerender(bodyUi({ toolName, input: { query: '真实参数' }, resultText: '真实输出' }))
        expectText(host, /真实参数/, /真实输出/)
      }
    })
  })
})

const rowButton = (scope: ParentNode) => scope.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!

function assertFailureIcon(btn: HTMLButtonElement, labels: string[]) {
  const icon = btn.querySelector<HTMLElement>('.helmx-timeline-row-icon')!
  assert.equal(btn.getAttribute('aria-haspopup'), 'dialog')
  assert.ok(btn.closest('.helmx-timeline-row')?.hasAttribute('data-error'))
  assert.ok(!btn.querySelector('.helmx-timeline-row-status') && icon.querySelector('.lucide-x'))
  assert.deepEqual([icon.title, icon.getAttribute('aria-hidden')], ['Failed', 'true'])
  assert.deepEqual(ariaNameParts(btn), labels)
  return icon
}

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
  await withMountedRoot(rowUi({ toolName: 'bash', status: 'done', durationMs: 120, input: { command: 'ls' }, resultText: 'a\nb' }), async ({ host, rerender }) => {
    const row = rowButton(host)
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
    await rerender(rowUi({ status: 'running', startedAt: Date.now() - 120_000 }))
    assert.match(host.querySelector('.helmx-timeline-row-trailing')?.textContent ?? '', /^\d+m\d+s$/)
    assert.ok(host.querySelector('.helmx-timeline-row-trailing .tabular-nums'))
    await rerender(rowUi({ status: 'running' }))
    assert.equal(host.querySelector('.helmx-timeline-row-trailing')?.textContent ?? '', '')
    await rerender(rowUi({ status: 'done', durationMs: 1500 }))
    assert.match(host.querySelector('.helmx-timeline-row-trailing')?.textContent ?? '', /1\.5s/)
    await rerender(rowUi({ toolName: 'bash', status: 'unknown', isError: false }))
    assert.ok(host.querySelector('.helmx-timeline-row-trailing') === null && host.querySelector('.helmx-timeline-row-leading .lucide-circle'))

    // A plugin without a row client uses the host detail reader.
    await rerender(rowUi({ toolName: 'subagent', input: { prompt: '保留插件的原始输入' }, resultText: '原始派工结果', toolView: { pluginId: 'builtin:workflow', spec: { id: 'subagent-view', toolNames: ['subagent'] } } }))
    assert.ok(!host.querySelector('.trace-toolview'))
    await actClick(host.querySelector('button.helmx-timeline-row-body'))
    assert.ok(findDetail()?.querySelector('.trace-tool-body'))
    assert.match(findDetail()?.textContent ?? '', /保留插件的原始输入/)
    assert.match(findDetail()?.textContent ?? '', /原始派工结果/)
    await closeDetail()

    // single-line stats: write lines / edit +N -N / bash none
    await rerender(rowUi({ toolName: 'write', input: { path: '/a', content: 'a\nb\nc' } }))
    assert.match(host.querySelector('.trace-row-stats')?.textContent ?? '', /3 lines/)
    await rerender(rowUi({ toolName: 'edit', presentationMeta: validEditMeta([{ kind: 'remove', oldLine: 2, text: 'a' }, { kind: 'add', newLine: 2, text: 'b' }, { kind: 'add', newLine: 3, text: 'c' }]) }))
    const stats = host.querySelector('.trace-row-stats')!
    expectText(stats, /\+2/, /−1/)
    assert.match(stats.getAttribute('title') ?? '', /Applied diff/)
    await rerender(rowUi({ toolName: 'bash', input: { command: 'ls' } }))
    assert.ok(host.querySelector('.trace-row-stats') === null)

    // ask_user row contract
    await rerender(rowUi({ toolName: 'ask_user', status: 'done', input: { question: '继续采用方案 A 吗？' }, presentationMeta: { title: '继续采用方案 A 吗？', questionCount: 1, outcome: 'answered' } }))
    const askRow = rowButton(host)
    assert.deepEqual(ariaNameParts(askRow), ['Question', '继续采用方案 A 吗？', 'Replied'])
    assert.ok(askRow.querySelector('.helmx-timeline-row-status .badge') && !askRow.querySelector('.helmx-timeline-row-status .helmx-timeline-row-chevron'))
  })

  // Only the failed child's leading icon is red. The row stays closed across a running → failed transition.
  for (const [key, command, durationMs, elapsed, resultText, inspect] of [
    ['tr-1', 'pnpm test', 250, '250ms', 'assertion boom', true],
    ['tr-2', 'exit 2', 420, '420ms', 'stderr detail', false],
  ] as const) {
    const call = { key, input: { command } }
    const failed = rowUi({ ...call, status: 'error', isError: true, durationMs, resultText })
    await withHostStyles(inspect ? rowUi({ ...call, status: 'running' }) : failed, async ({ host, rerender }) => {
      const btn = rowButton(host)
      if (inspect) {
        await actClick(btn)
        await closeDetail()
        assert.ok(findDetail() === null)
        await rerender(failed)
      }
      const icon = assertFailureIcon(btn, ['bash', 'Failed', command, elapsed])
      assert.equal(btn.querySelector('.helmx-timeline-row-trailing')?.textContent, elapsed)
      assert.ok(host.querySelector('.trace-expanded-body') === null)
      const probe = host.appendChild(Object.assign(document.createElement('span'), { style: 'color: var(--err)' }))
      const errRgb = getComputedStyle(probe).color
      probe.remove()
      assert.equal(getComputedStyle(icon).color, errRgb)
      assert.notEqual(getComputedStyle(btn.querySelector('.helmx-timeline-row-summary')!).color, errRgb)
      await actClick(btn)
      assert.match(findDetail()?.textContent ?? '', new RegExp(resultText))
    })
  }
  await withMountedRoot(rowUi({ toolName: 'ask_user', status: 'done', input: { question: '继续吗？' }, presentationMeta: { title: '继续吗？', questionCount: 1, outcome: 'error' } }), ({ host }) => {
    assertFailureIcon(rowButton(host), ['Question', 'Failed', '继续吗？'])
  })

  // 3. CSS structure regression: long command ellipsis + subagent inner row parity
  const longCmd = 'cd /root/code/helm && (ls -l /proc/[0-9]*/cwd 2>/dev/null | rg -c helm) && pnpm --filter @helmx/web build && echo done'
  await withHostStyles(rowUi({ toolName: 'bash', status: 'done', durationMs: 1500, input: { command: `${longCmd}\n# ignored` }, resultText: 'ok' }), async ({ host, rerender }) => {
    assertRowStructure(host, { title: 'bash', elapsed: '1.5s', summary: longCmd })
    const summaryEl = host.querySelector<HTMLElement>('.helmx-timeline-row-summary')!
    const ss = getComputedStyle(summaryEl)
    assert.equal(ss.overflowX, 'clip')
    assert.notEqual(ss.overflowY, 'hidden')
    assert.equal(getComputedStyle(host.querySelector('.helmx-timeline-row-content')!).flexWrap, 'nowrap')
    const body = rowButton(host)
    assert.deepEqual(ariaNameParts(body), ['bash', longCmd, '1.5s'])
    await actClick(body)
    assert.equal(body.querySelector('.helmx-timeline-row-trailing')?.textContent, '1.5s')

    resetServerClock()
    await rerender(rowUi({ toolName: 'bash', status: 'running', startedAt: Date.now() - 120_000, input: { command: 'sleep 1' } }))
    assertRowStructure(host, { title: 'bash', elapsed: '2m00s', summary: 'sleep 1' })
  })

  await withHostStyles(processUi([
    { kind: 'thinking', thinking: { key: 'sub-think', text: '子代理先检查截断根因' } },
    { kind: 'tool', tool: trace({ key: 'sub-bash', toolName: 'bash', status: 'done', durationMs: 2340, input: { command: 'rg -n "b..." packages/web/src && echo ok' }, resultText: 'ok' }) },
  ], false), async ({ host }) => {
    await actClick(host.querySelector(SUMMARY_BTN_SEL))
    const innerRow = host.querySelector<HTMLElement>('.trace-group-steps [data-activity="tool"] .helmx-timeline-row')!
    assert.equal(innerRow.querySelector('.helmx-sr-only')?.textContent, 'bash')
    assert.equal(innerRow.querySelector('.helmx-timeline-row-summary')?.textContent, 'rg -n "b..." packages/web/src && echo ok')
    assert.ok(innerRow.querySelector('.helmx-timeline-row-actions') === null)
    const innerBody = rowButton(innerRow)
    assert.equal(innerBody.getAttribute('data-outline-card-id'), null)
    await actClick(innerBody)
    assert.ok(findDetail()?.querySelector('.trace-expanded-body') !== null)
    assert.equal(innerBody.querySelector('.helmx-timeline-row-trailing')?.textContent, '2.3s')
  })
})

test('同一时间线仅保留当前详情，跨回合重名步骤互不串用，失效后不复活', async () => {
  const conversation = makeConversation({ id: 1, status: 'working' })
  const turn = (id: number): Parameters<typeof AssistantTurnView>[0]['turn'] => ({
    kind: 'assistant', key: `turn:${id}`, entryIds: [id], live: true,
    segments: [{ kind: 'thinking', key: 'think:0', thinking: { key: 'think:0', text: `Reasoning ${id}`, active: true } }],
  })
  const timeline = (both = true) => <ConversationTimeline conversation={conversation} detailEntries={[]} onRequestEdit={() => {}}
    timelineItems={[turn(1), ...(both ? [turn(2)] : []), { kind: 'divider', divider: 'compaction', key: 'divider:3', entryId: 3, summary: 'Summary body' }]} />
  await withStoreRoot(store, timeline(), async ({ host, rerender }) => {
    const [first, second, summary] = host.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="dialog"]')
    await actClick(first!)
    expectText(findDetail()!, /Reasoning 1/)
    await actClick(summary!)
    assert.equal(document.querySelectorAll('.helmx-timeline-detail').length, 1)
    expectText(findDetail()!, /Summary body/)
    await actClick(second!)
    assert.equal(document.querySelectorAll('.helmx-timeline-detail').length, 1)
    expectText(findDetail()!, /Reasoning 2/)
    await rerender(timeline(false))
    assert.ok(!findDetail())
    await rerender(timeline())
    assert.ok(!findDetail())
  })
})

test('先到的实时工具在历史补齐和结算后保留同一个详情，切换会话不沿用', async () => {
  const live: ConversationLive = { conversationId: 17, updatedAt: 1, text: '', tools: [
    { toolName: 'bash', callId: 'c', input: { command: 'echo hydration' }, status: 'running' },
  ] }
  const entries = [humanEntry(1, 'Start', { id: 'u' }), assistantEntry(2, [toolCall('c', 'bash', { command: 'echo hydration' })])]
  const frame = (detailEntries: ConversationEntry[], running: boolean, id = 17) => <ConversationTimeline
    conversation={makeConversation({ id, status: running ? 'working' : 'idle' })} detailEntries={detailEntries}
    live={running ? live : undefined} onRequestEdit={() => {}} />
  await withStoreRoot(store, frame([], true), async ({ host, rerender }) => {
    await actClick(host.querySelector('.conv-activity-feed button'))
    const dialog = findDetail()!
    expectText(dialog, /echo hydration/)
    await rerender(frame(entries, true))
    assert.ok(findDetail() === dialog)
    const settled = [...entries, toolRes(3, 'c', 'bash', { text: 'done here' })]
    await rerender(frame(settled, false))
    assert.ok(findDetail() === dialog)
    expectText(dialog, /done here/)
    await rerender(frame(settled, false, 18))
    assert.ok(!findDetail())
  })
})

test('每次读取独立展示并可连续翻页，前插步骤和预览移出后选中同一个调用', async () => {
  const read = (path: string): StepFixture => ({ kind: 'tool', tool: trace({ key: path, toolName: 'read', input: { path }, resultText: `Contents of ${path}` }) })
  const steps = [read('a.ts'), read('b.ts')]
  await withMountedRoot(processUi(steps, true), async ({ host, rerender }) => {
    const preview = host.querySelectorAll('.conv-activity-feed button')
    assert.equal(preview.length, 2)
    expectText(preview[0]!, /a.ts/)
    expectText(preview[1]!, /b.ts/)
    await actClick(preview[0]!)
    const dialog = findDetail()!
    expectText(dialog, /1\/2/, /Contents of a.ts/)
    await actKey(dialog, 'ArrowRight')
    expectText(dialog, /2\/2/, /Contents of b.ts/)
    const more = Array.from({ length: 4 }, (_, i): StepFixture => ({ kind: 'tool', tool: trace({ key: `later:${i}`, input: { command: `echo ${i}` } }) }))
    await rerender(processUi([read('before.ts'), ...steps, ...more], true))
    assert.ok(!preview[0]!.isConnected && findDetail() === dialog)
    expectText(dialog, /3\/7/, /Contents of b.ts/)
    await rerender(processUi(more, true))
    assert.ok(!findDetail())
  })
})

test('注记独立打开，回答插件停用后同一调用切回宿主正文和步骤顺序', async () => {
  const pluginId = 'demo:answer'
  const conversation = makeConversation({ id: 7, status: 'working' })
  const model = makeTestStore({ conversations: [conversation], plugins: [makePlugin({ id: pluginId, clientHashes: { 'index.tsx': 'answer' } })],
    uiContributions: [{ pluginId, surface: 'tool.view', spec: {
      id: 'card', toolNames: ['card'], placement: 'answer',
      client: { module: 'index.tsx', export: 'Card' }, detailClient: { module: 'index.tsx', export: 'Detail' },
    } }],
  })
  seedPluginClientModule(pluginId, 'index.tsx', {
    Card: ({ detail }: ToolViewProps) => <TimelineRow title="Answer" detail={detail} />,
    Detail: () => <div>Plugin detail</div>,
  }, 'answer')
  const entries = [humanEntry(1, 'Start'), assistantEntry(2, [{ type: 'text', text: 'Checking\nFull note' }, toolCall('a', 'read', { path: 'a' })]),
    toolRes(3, 'a', 'read', { text: 'First result' }), assistantEntry(4, [toolCall('b', 'card', {})]), toolRes(5, 'b', 'card', { text: 'Stored result' })]
  try {
    await withStoreRoot(model, <ConversationTimeline conversation={conversation} detailEntries={entries} onRequestEdit={() => {}} />, async ({ host }) => {
      await actClick(host.querySelector('[data-activity="note"] button'))
      expectText(findDetail()!, /Full note/)
      assert.ok(!findDetail()!.querySelector('.helmx-timeline-detail-navigation'))
      await closeDetail()
      await actClick(buttonByText(host, 'Answer'))
      const dialog = findDetail()!
      await waitForCondition(() => !!dialog.textContent?.includes('Plugin detail'))
      assert.ok(!dialog.querySelector('.helmx-timeline-detail-navigation'))
      await act(async () => model.updateLive(state => ({ ...state, plugins: [], uiContributions: [] })))
      assert.ok(dialog === findDetail())
      assert.doesNotMatch(dialog.textContent ?? '', /Plugin detail/)
      expectText(dialog, /2\/2/, /Stored result/)
      await actKey(dialog, 'ArrowLeft')
      expectText(dialog, /First result/)
    })
  } finally { model.dispose(); resetPluginClientCache() }
})

test('四行动态中间的命令连续输出和完成都不挤走其他记录', async () => {
  const commands = ['previous', 'report', 'verify', 'after']
  const frame = (resultText?: string, settled = false) => processUi(commands.map(key => ({
    kind: 'tool', tool: trace({ key, input: { command: key }, status: key === 'verify' && !settled ? 'running' : 'done',
      ...(key === 'verify' && { resultText }) }),
  })), !settled)
  await withMountedRoot(frame(), async ({ host, rerender }) => {
    const rows = () => [...host.querySelectorAll<HTMLElement>('.conv-activity-feed .conv-activity-item')]
    const initial = rows()
    assert.deepEqual(initial.map(row => row.querySelector('.helmx-timeline-row-summary')?.textContent), commands)
    const positions = initial.map(row => row.style.transform)
    for (const next of [frame('Checking 10%'), frame('Checking 10%\nChecking 20%'), frame('done', true)]) {
      await rerender(next)
      const current = rows()
      assert.deepEqual(current.map(row => row.style.transform), positions)
      assert.ok(current.every((row, i) => row === initial[i]))
      assert.ok(!host.querySelector('.conv-activity-feed [data-activity=output]'))
    }
  })
})

test('并行调用逆序完成时，动态行、展开记录和详情保持调用顺序', async () => {
  const frame = (first: ToolTrace['status'], second: ToolTrace['status']) => processUi([
    { kind: 'tool', tool: trace({ key: 'build', input: { command: 'pnpm build' }, status: first }) },
    { kind: 'tool', tool: trace({ key: 'inspect', input: { command: 'cat timeline-model.ts' }, status: second }) },
  ], first === 'running')
  await withMountedRoot(frame('running', 'running'), async ({ host, rerender }) => {
    const rows = () => [...host.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="dialog"]')]
    const commands = () => rows().map(row => row.querySelector('.helmx-timeline-row-summary')?.textContent)
    const expected = ['pnpm build', 'cat timeline-model.ts']
    const first = rows()[0]!
    assert.deepEqual(commands(), expected)
    await rerender(frame('running', 'done'))
    assert.deepEqual(commands(), expected)
    assert.ok(rows()[0] === first)
    await actClick(rows()[1]!)
    assert.equal(findDetail()?.querySelector('.helmx-timeline-detail-position')?.textContent, '2/2')
    await closeDetail()
    const toggle = host.querySelector<HTMLButtonElement>(SUMMARY_BTN_SEL)!
    await actClick(toggle)
    assert.deepEqual(commands(), expected)
    await actClick(toggle)
    await rerender(frame('done', 'done'))
    assert.deepEqual(commands(), expected)
  })
})

test('TurnProcess：失败折叠、tooltip 耗时拆分(i18n)、active 手动收起、单思考步与同名工具逐条显示', async () => {
  // 1. Group never propagates failures upward: no red row, no failed-name summary, no "N failed" badge; only the failed child carries the left × and stays collapsed
  const failSteps: StepFixture[] = [
    { kind: 'thinking', thinking: { key: 'th1', text: '先检查环境' } },
    { kind: 'tool', tool: trace({ key: 't1', toolName: 'read', durationMs: 120, input: { path: '/a' } }) },
    { kind: 'tool', tool: trace({ key: 't2', toolName: 'bash', status: 'error', isError: true, durationMs: 1380, input: { command: 'pnpm test' }, resultText: 'exit 1' }) },
  ]
  await withMountedRoot(processUi(failSteps, false), async ({ host }) => {
    const btn = host.querySelector<HTMLButtonElement>(SUMMARY_BTN_SEL)!
    const root = btn.closest<HTMLElement>('.helmx-timeline-row')!
    assert.deepEqual([btn.getAttribute('aria-expanded'), root.hasAttribute('data-error'), root.querySelector('.helmx-timeline-row-icon') !== null, ariaNameParts(btn), btn.querySelector('.helmx-timeline-row-status'), btn.querySelector('.helmx-timeline-row-trailing')?.textContent], [
      'false', false, false, ['Execution process'], null, undefined,
    ])
    assert.doesNotMatch(btn.textContent ?? '', /Model|Tools|failed|失败/)

    await actClick(btn)
    assert.equal(host.querySelectorAll('.trace-group-steps .helmx-timeline-row[data-error]').length, 1)
    const fBtn = host.querySelector<HTMLButtonElement>('.trace-group-steps .helmx-timeline-row[data-error] button.helmx-timeline-row-body')!
    assertFailureIcon(fBtn, ['bash', 'Failed', 'pnpm test', '1.4s'])
    assert.equal(fBtn.querySelector('.helmx-timeline-row-trailing')?.textContent, '1.4s')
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
    await withStoreRoot(localeStore, e(ProcessFixture, {
      steps: [
        { kind: 'thinking', thinking: { key: 'th1', text: 'Check', responseDurationMs: 3200 } },
        { kind: 'tool', tool: trace({ key: 't1', durationMs: 5000 }) },
        { kind: 'tool', tool: trace({ key: 't2', durationMs: 5000, status: 'error', isError: true }) },
      ],
      active: false, conversationId: 1,
    }), async ({ host }) => {
      const btn = host.querySelector<HTMLButtonElement>(SUMMARY_BTN_SEL)!
      assert.equal(btn.textContent, 'Execution process')
      await actHover(btn)
      await waitForCondition(() => document.querySelector('[role="tooltip"]') !== null)
      const tip = document.querySelector('[role="tooltip"]')!
      expectText(tip, /Model 3\.2s/, /Tools 10\.0s/, /cumulative time/)
      assert.equal(btn.getAttribute('aria-describedby'), tip.id)

      await act(async () => { localeStore.setLocale('zh-CN') })
      // 失败不向上传播：切换语言后分组行依旧没有失败徽标，也不报红
      assert.ok(!btn.closest('.helmx-timeline-row')!.hasAttribute('data-error'))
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
  const activeSteps: StepFixture[] = [
    { kind: 'tool', tool: trace({ key: 't1', toolName: 'bash', status: 'error', isError: true, durationMs: 400 }) },
    { kind: 'tool', tool: trace({ key: 't2', toolName: 'read', status: 'running' }) },
  ]
  await withMountedRoot(processUi(activeSteps, true), async ({ host, rerender }) => {
    const btn = host.querySelector<HTMLButtonElement>(SUMMARY_BTN_SEL)!
    assert.equal(btn.getAttribute('aria-expanded'), 'false')
    await actClick(btn)
    assert.equal(btn.getAttribute('aria-expanded'), 'true')
    assert.match(btn.textContent ?? '', /Calls · 2/)
    await actClick(btn)
    assert.ok(!btn.closest('.helmx-timeline-row')!.hasAttribute('data-error'))

    await rerender(processUi([activeSteps[0]!, { kind: 'tool', tool: trace({ key: 't2', toolName: 'read', status: 'error', isError: true, durationMs: 100 }) }, { kind: 'tool', tool: trace({ key: 't3', toolName: 'bash', status: 'running' }) }], true))
    assert.deepEqual([btn.getAttribute('aria-expanded'), btn.querySelector('.conv-activity-count')?.textContent, btn.closest('.helmx-timeline-row')!.hasAttribute('data-error')], ['false', 'Calls · 3', false])

    const settled: StepFixture[] = [activeSteps[0]!, { kind: 'tool', tool: trace({ key: 't2', toolName: 'read', durationMs: 100 }) }]
    await rerender(processUi(settled))
    assert.deepEqual([...host.querySelectorAll('.conv-activity-feed .helmx-timeline-row-trailing')].map(el => el.textContent), ['400ms', '100ms'])
    assert.equal(btn.getAttribute('aria-expanded'), 'false')

    // 同一组跨失败结算后再次活动（重试进入原组）：人工收起保持，直到用户再次点击
    await rerender(processUi([...settled, { kind: 'tool', tool: trace({ key: 't3', toolName: 'bash', status: 'running', input: { command: 'pnpm test --retry' } }) }], true))
    assert.equal(btn.getAttribute('aria-expanded'), 'false')
    await actClick(btn)
    assert.equal(btn.getAttribute('aria-expanded'), 'true')
    await rerender(processUi([...settled, { kind: 'tool', tool: trace({ key: 't3', toolName: 'bash', status: 'done', durationMs: 100 }) }], false))
    assert.equal(btn.getAttribute('aria-expanded'), 'true')

    await rerender(processUi([{ kind: 'thinking', thinking: { key: 'only', text: '单步思路' } }], false))
    const singleBtn = host.querySelector<HTMLButtonElement>('button[aria-haspopup=dialog]')!
    assert.deepEqual([singleBtn.querySelector('.helmx-timeline-row-title')?.textContent, singleBtn.querySelector('.helmx-timeline-row-status'), singleBtn.querySelector('.helmx-timeline-row-trailing')], ['Thinking', null, null])
  })

  // 4. 历史过程按执行顺序显示同名调用，每一行直接打开对应详情。
  await withMountedRoot(processUi([
    { kind: 'thinking', thinking: { key: 'th-rep', text: '读取相关源码' } },
    { kind: 'tool', tool: trace({ key: 'r1', toolName: 'read', durationMs: 40, input: { path: 'src/a.ts' }, resultText: 'first file content' }) },
    { kind: 'tool', tool: trace({ key: 'r2', toolName: 'read', durationMs: 50, input: { path: 'src/b.ts' }, resultText: 'second file content' }) },
    { kind: 'tool', tool: trace({ key: 'r3', toolName: 'read', durationMs: 60, input: { path: 'src/c.ts' }, resultText: 'third file content' }) },
    { kind: 'tool', tool: trace({ key: 'b1', toolName: 'bash', durationMs: 100, input: { command: 'pnpm test' } }) },
  ]), async ({ host }) => {
    const rootBtn = host.querySelector<HTMLButtonElement>(SUMMARY_BTN_SEL)!
    assert.equal(rootBtn.textContent, 'Execution process')
    await actClick(rootBtn)
    const buttons = [...host.querySelectorAll<HTMLButtonElement>('.trace-group-steps button.helmx-timeline-row-body')]
    assert.deepEqual(buttons.map(ariaNameParts), [
      ['Thinking'], ['read', 'src/a.ts', '40ms'], ['read', 'src/b.ts', '50ms'], ['read', 'src/c.ts', '60ms'], ['bash', 'pnpm test', '100ms'],
    ])
    assert.ok(buttons.every((button) => button.getAttribute('aria-haspopup') === 'dialog'))
    await actClick(buttons[2]!)
    assert.match(findDetail()?.textContent ?? '', /second file content/)
    await closeDetail()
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
      toolView: { pluginId: 'demo:tv', spec: { id: 'rr', toolNames: ['subagent'], replaceRow: true, client: { module: 'index.tsx', export: 'PluginToolRow' } } },
    })), async ({ host }) => {
      const row = host.querySelector<HTMLElement>('.helmx-timeline-row')!
      const disc = rowButton(row)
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
      const toggle = rowButton(host)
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
  const tool = (callId: string, exp: string): StepFixture => ({ kind: 'tool', tool: trace({
    key: callId, callId, toolName: 'demo_tool', status: 'error', isError: true,
    input: { nested: { password: 'private-text', data: callId } }, resultText: 'dispatch diagnostic',
    presentationMeta: { id: callId }, resultEntryId: 8, resultTruncation: { truncated: true }, artifactRef: 'art_1',
    toolView: { pluginId, spec: { id: 'detail', toolNames: ['demo_tool'], detailClient: { module: 'details.tsx', export: exp } } },
  }) })
  try {
    await withMountedRoot(e(HostStoreProviders, { value: model }, e(ProcessFixture, {
      steps: [tool('first', 'Detail'), tool('second', 'Missing')], active: true, conversationId: 7,
    })), async ({ host }) => {
      assert.equal(received.length, 0)
      await actClick(host.querySelector(SUMMARY_BTN_SEL))
      await actClick(host.querySelector('.trace-group-steps .helmx-timeline-row-body'))
      await waitForCondition(() => received.length > 0)
      const panel = findDetail()!
      assert.deepEqual([received.at(-1)?.callId, received.at(-1)?.conversationId, received.at(-1)?.presentationMeta, received.at(-1)?.status], ['first', 7, { id: 'first' }, 'error'])
      assert.match(panel.textContent ?? '', /1\/2.*Open target.*dispatch diagnostic.*Load more preview.*Raw data.*Open full artifact/s)
      assert.doesNotMatch(panel.textContent ?? '', /private-text|"nested"/)
      await actClick(buttonByText(panel, 'Raw data'))
      assert.match(panel.textContent ?? '', /"nested".*"password": "private-text"/s)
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
    await withMountedRoot(bodyUi({ toolName: 'demo_tool', input: { prompt: input }, resultText }), async ({ host }) => {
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

  const SubagentShardObserver = memo(function SubagentShardObserver({ callId }: { callId: string }) {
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

  const baseConv = makeConversation(1, { title: '主会话', tags: ['worker'], cwd: '/repo', model: 'faux/m1', createdAt: 1, updatedAt: 1 })
  const uiContributions = [{ pluginId: 'demo:wf-probe', surface: 'tool.view' as const, spec: { id: 'sp', toolNames: ['subagent'], scope: { tags: ['worker'] }, placement: 'record', replaceRow: true, client: { module: 'index.tsx', export: 'SubagentProbe' } } }]
  const plugins = [makePlugin({ id: 'demo:wf-probe', clientHashes: { 'index.tsx': 'h-tl-1' } })]
  const metaNative = { ok: true, execution: { conversationId: 42 } }
  const metaExternal = { ok: true, execution: { executionId: 'pane-99' } }
  const initialEntries = [
    humanEntry(1, '执行子任务'),
    assistantEntry(2, [
      toolCall('sub_1', 'subagent', { prompt: '首轮' }),
      toolCall('ext_1', 'subagent', { prompt: '外部首轮', agentType: 'herdr:codex' }),
    ]),
    toolRes(3, 'sub_1', 'subagent', { text: '首轮完成', details: metaNative }),
    toolRes(4, 'ext_1', 'subagent', { text: '外部首轮完成', details: metaExternal }),
  ]
  const noop = () => {}
  const tlUi = (entries: ConversationEntry[], live?: ConversationLive, conversation = baseConv) =>
    e(HostStoreProviders, { value: makeTestStore({ conversations: [baseConv], conversationDetails: { 1: { ...baseConv, entries } }, conversationLives: live ? { 1: live } : {}, plugins, uiContributions }) },
      e(ConversationTimeline, { conversation: live ? { ...conversation, status: 'working' } : conversation, detailEntries: entries, ...(live ? { live } : {}), onRequestEdit: noop }))

  try {
    await withMountedRoot(tlUi(initialEntries, undefined, { ...baseConv, tags: [] }), async ({ host, rerender }) => {
      assert.ok(host.querySelector('[data-process-toggle="shell"]') && !host.querySelector('.subagent-probe'))
      await rerender(tlUi(initialEntries))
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
        assistantEntry(5, [toolCall('bash_1', 'bash', { command: 'ls' })]),
        toolRes(6, 'bash_1', 'bash', { text: 'ok', details: { exitCode: 0 } }),
      ]
      await rerender(tlUi(withBash, { conversationId: 1, updatedAt: 200, text: '正在继续处理…', tools: [{ callId: 'read_live', toolName: 'read', status: 'running', input: { path: 'a.ts' } }] }))
      await waitForCondition(() => host.textContent?.includes('正在继续处理…') === true)
      assert.equal(observedShards.get('sub_1'), initialShard)
      assert.equal(shardRenders.get('sub_1'), rendersBefore)

      await rerender(tlUi([...withBash, assistantEntry(7, [toolCall('sub_2', 'subagent', { resume: 42, prompt: '续接' })])]))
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

test('AssistantTurnView：连续派工与详情、TurnTouchedFilesBar 联动与防误路由、保留服务端入参', async () => {
  resetPluginClientCache()
  seedPluginClientModule('demo:subtasks', 'index.tsx', {
    Detail: ({ input }: { input: { name: string } }) => e('span', null, input.name),
  }, 'h1')
  const { store: subStore, workbenchCalls } = touchedFileWorkbench([makePlugin({ id: 'demo:subtasks', clientHashes: { 'index.tsx': 'h1' } })])
  const toolView = { pluginId: 'demo:subtasks', spec: { id: 'dispatch', toolNames: ['subagent'], title: 'Dispatch', line: [{source: 'meta' as const, model: 'model', thinkingLevel: 'effort'}, {source: 'input' as const, summary: 'name', model: 'model', thinkingLevel: 'effort'}], detailClient: { module: 'index.tsx', export: 'Detail' } } }
  const conv = makeConversation({ id: 9, status: 'idle', cwd: '/repo' })
  const subtasks = (running: boolean) => e(AssistantTurnView, { conversation: conv, onForkFromHere: async () => {}, turn: {
    kind: 'assistant', key: 'turn:9', entryIds: [901, 902], live: running,
    segments: [
      { kind: 'tool', key: 'tool:sub1', tool: trace({ key: 'tool:sub1', callId: 'sub1', toolName: 'subagent', status: running ? 'running' : 'done', input: { name: 'Worker Alpha', model: 'tier/reviewer', effort: 'medium' }, presentationMeta: running ? undefined : { model: 'provider/verified', effort: 'high' }, toolView }) },
      { kind: 'tool', key: 'tool:sub2', tool: trace({ key: 'tool:sub2', callId: 'sub2', toolName: 'subagent', status: running ? 'running' : 'error', isError: !running, input: { name: 'Worker Beta', model: 'provider/fast', effort: 'off' }, toolView }) },
      { kind: 'tool', key: 'tool:edit1', tool: trace({ key: 'tool:edit1', toolName: 'edit', input: { path: '/repo/src/app.ts' }, presentationMeta: validEditMeta([{ kind: 'add', newLine: 1, text: 'new line' }]) }) },
    ],
  } })
  try {
    await withStoreRoot(subStore, subtasks(true), async ({ host, rerender }) => {
      const toggle = host.querySelector<HTMLButtonElement>('[data-process-toggle="shell"]')!
      assert.match(host.textContent ?? '', /Worker Alpha/)
      assert.deepEqual([...host.querySelectorAll('.conv-activity-feed .helmx-model-badge')].map(el => el.textContent), ['tier/reviewer·medium', 'fast'])
      await actClick(toggle)
      await rerender(subtasks(false))
      assert.equal(toggle.getAttribute('aria-expanded'), 'true')
      const rows = [...host.querySelectorAll('.msg-ai-process-body .helmx-timeline-row')]
      assert.deepEqual(rows.map(row => row.hasAttribute('data-error')), [false, true, false])
      const firstTask = rows[0]!.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!
      assert.ok(ariaNameParts(firstTask).includes('verified·high'))
      assert.deepEqual(rows.map(row => row.querySelector('.helmx-model-badge')?.textContent), ['verified·high', 'fast', undefined])
      await actClick(firstTask)
      await waitForCondition(() => !!findDetail()?.textContent?.includes('Worker Alpha'))
      await actKey(findDetail(), 'ArrowRight')
      await waitForCondition(() => !!findDetail()?.textContent?.includes('Worker Beta'))
      await closeDetail()
      await waitForCondition(() => document.activeElement === firstTask)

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
    await withStoreRoot(decoyStore, subtasks(false), async ({ host }) => {
      assert.equal([...host.querySelectorAll('button')].some((b) => b.textContent?.includes('View changes')), false)
    })

    const regTurn: Parameters<typeof AssistantTurnView>[0]['turn'] = {
      kind: 'assistant', key: 'turn:22', entryIds: [2201], live: false,
      segments: [
        { kind: 'tool', key: 'tool:gen-err', tool: trace({ key: 'tool:gen-err', toolName: 'webhook_call', status: 'error', isError: true,
          toolView: { pluginId: 'demo', spec: { id: 'hook', toolNames: ['webhook_call'], line: [{ source: 'input', summary: 'endpoint' }] } },
          input: { token: '{{HX_TOKEN_1234abcd}}', apiKey: '[REDACTED]', endpoint: '/hooks/build' } }) },
      ],
    }
    await withStoreRoot(subStore, e(AssistantTurnView, { turn: regTurn, conversation: conv, onForkFromHere: async () => {} }), async ({ host }) => {
      await actClick(host.querySelector('[data-process-toggle="shell"]'))
      assert.ok(!host.textContent?.includes('{{HX_TOKEN_1234abcd}}'))
      const errChildBtn = host.querySelector<HTMLButtonElement>('.msg-ai-process-body .trace-group-steps .helmx-timeline-row[data-error] button.helmx-timeline-row-body')!
      assert.match(errChildBtn.textContent ?? '', /\/hooks\/build/)
      await actClick(errChildBtn)
      const rawToggles = [...findDetail()!.querySelectorAll<HTMLButtonElement>('button.btn-inline')].filter((b) => b.textContent?.includes('Raw data'))
      assert.ok(rawToggles.length >= 1 && rawToggles.every((t) => t.getAttribute('aria-expanded') === 'false'))
      assert.ok(findDetail()?.textContent?.includes('{{HX_TOKEN_1234abcd}}'))
      assert.ok(findDetail()?.textContent?.includes('[REDACTED]'))
    })

    // Default TurnTouchedFilesContext and generic parameter formatting.
    function Probe() { return e('span', { 'data-probe': useTurnTouchedFiles().map((f) => f.path).join(',') }) }
    await withMountedRoot(e(Probe), async ({ host }) => { assert.equal(host.querySelector('[data-probe]')?.getAttribute('data-probe'), '') })
    assert.deepEqual(inputKvEntries({ token: '{{HX_API_KEY_1234abcd}}', password: '[REDACTED]', maxTokens: 500, endpoint: '/ok' }), [
      { key: 'token', value: '{{HX_API_KEY_1234abcd}}', format: 'text' },
      { key: 'password', value: '[REDACTED]', format: 'text' },
      { key: 'maxTokens', value: '500', format: 'text' },
      { key: 'endpoint', value: '/ok', format: 'text' },
    ])
  } finally {
    resetPluginClientCache()
  }
})

function touchedFileWorkbench(plugins: ReturnType<typeof makePlugin>[] = []) {
  const workbenchCalls: Array<NonNullable<Parameters<ReturnType<typeof makeTestStore>['actions']['openRightWorkbench']>[0]>> = []
  const store = makeTestStore({
    locale: 'en',
    plugins: [...plugins, makePlugin({ id: 'builtin:changes', actions: ['inspect_workspace', 'inspect_workspace_file'] })],
    uiContributions: [{ pluginId: 'builtin:changes', surface: 'workbench.panel', spec: { id: 'changes', label: { en: 'Changes', 'zh-CN': '变更' }, icon: 'file-diff', layout: 'full-bleed', preferredWidth: 'wide', purpose: 'workspace-changes', client: { module: 'index.tsx', export: 'X' } } }],
    actionOverrides: { openRightWorkbench: opts => { if (opts) workbenchCalls.push(opts) } },
  })
  return { store, workbenchCalls }
}

function multiFileTurn(conv: ReturnType<typeof makeConversation>) {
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
      ...paths.map((p, idx) => ({
        kind: 'tool' as const, key: `tool:e${idx}`,
        tool: trace({
          key: `tool:e${idx}`, toolName: 'edit', input: { path: p },
          presentationMeta: { ...validEditMeta([{ kind: 'add', newLine: 1, text: `change-${idx}` }]), path: p },
        }),
      })),
      { kind: 'text', response: { state: 'settled' }, key: 't-multi', text: 'Done.' },
    ],
  }
  return e(AssistantTurnView, { turn: multiTurn, conversation: conv, onForkFromHere: async () => {} })
}

const actionButton = (root: ParentNode, label: string) => root.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!
const viewerPosition = (dialog: HTMLElement) => dialog.querySelector('.turn-touched-viewer-pos')?.textContent ?? null
const diffRows = (dialog: HTMLElement) => [...dialog.querySelectorAll<HTMLButtonElement>('.turn-touched-viewer-row')]

async function openSecondDiff(dialog: HTMLElement) {
  const rows = diffRows(dialog)
  assert.equal(rows.length, 8)
  assert.equal(rows[1]!.querySelector('.turn-touched-viewer-row-name')?.textContent, 'index.ts')
  assert.equal(rows[1]!.querySelector('.turn-touched-viewer-row-dir')?.textContent, 'packages/ui/src')
  assert.ok(dialog.querySelector('.turn-touched-viewer-pos') === null)
  await actClick(rows[1]!)
  assert.ok(dialog.querySelector('.turn-touched-viewer-detail') !== null)
  assert.match(dialog.textContent ?? '', /change-1/)
}

test('TurnTouchedFilesBar：桌面居中 ModalDialog 预览 diff（列表/详情/返回、上一项下一项与安全左右键、完整文件固定意图、焦点归还）', async () => {
  const { isSafeArrowPagingTarget, diffFilePosition } = await import('../src/conversation/turn-touched-viewer-model.js')
  const fileCalls: Array<Parameters<ReturnType<typeof makeTestStore>['actions']['openFilePreview']>[0]> = []
  const { store, workbenchCalls } = touchedFileWorkbench()
  stubStoreActions(store, { openFilePreview: (opts) => { if (opts.mode === 'pinned') opts.onPromote?.(); fileCalls.push(opts) } })
  const conv = makeConversation({ id: 12, status: 'idle', cwd: '/repo' })
  store.updateLive(state => ({ ...state, conversations: [conv] }))
  const viewerEl = () => document.querySelector<HTMLElement>('.turn-touched-viewer-modal[role="dialog"]')
  const fileBtn = (label: string) => actionButton(viewerEl()!, label)

  const late = deferred<Response>()
  let pending: AbortSignal | null | undefined
  await withFetchStub(async (_, init) => {
    if (pending) return new Response('ok\n')
    pending = init?.signal
    return late.promise
  }, async () => {
    await withStoreRoot(store, multiFileTurn(conv), async ({ host }) => {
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
      await openSecondDiff(viewer)
      assert.equal(viewer.querySelector('.turn-touched-viewer-detail-path')?.textContent, 'packages/ui/src/index.ts')
      assert.deepEqual([viewerPosition(viewer), fileBtn('Previous file').getAttribute('aria-disabled'), fileBtn('Next file').getAttribute('aria-disabled')], ['2/8', 'false', 'false'])

      // The same Open button survives paging. A late response still belongs to the previous diff.
      await actClick(buttonByText(viewer, /^Open file$/))
      await actClick(fileBtn('Next file'))
      assert.ok(pending?.aborted)
      await act(async () => late.resolve(new Response('previous file')))
      assert.equal(fileCalls.length, 0)
      assert.deepEqual([viewerPosition(viewer), viewer.querySelector('.turn-touched-viewer-title')?.textContent], ['3/8', 'web/src/index.ts'])
      assert.match(viewer.textContent ?? '', /change-2/)
      assert.doesNotMatch(viewer.textContent ?? '', /change-1/)

      // 左右键翻页：ArrowRight 下一项、ArrowLeft 上一项；带修饰键不劫持（浏览器/终端和弦照常）
      const rightEv = await actKey(viewer, 'ArrowRight')
      assert.deepEqual([rightEv.defaultPrevented, viewerPosition(viewer)], [true, '4/8'])
      const ctrlEv = await actKey(viewer, 'ArrowRight', { ctrlKey: true })
      assert.deepEqual([ctrlEv.defaultPrevented, viewerPosition(viewer)], [false, '4/8'])
      await actKey(viewer, 'ArrowLeft')
      assert.equal(viewerPosition(viewer), '3/8')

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
      assert.deepEqual([diffFilePosition([], 'x'), diffFilePosition([{ key: '/a', conversationId: 12, path: '/a', displayPath: '/a', outsideCwd: false, kind: 'edit', edits: [] }], '/a')], [null, null])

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
      await actClick(diffRows(viewerEl()!)[2]!)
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
      await actClick(actionButton(viewerEl()!, 'Back to file list'))
      assert.ok(viewerEl()!.querySelector('.turn-touched-viewer-list') !== null)
      await actClick(actionButton(viewerEl()!, 'Close'))
      await flushMacrotask()
      assert.ok(viewerEl() === null)

      // 普通点击「打开文件」不传 mode 且预览保持打开（宿主文件弹窗叠于其上，关闭后仍回到 diff）；Shift 单击固定标签页并收起预览
      await actClick(chips[0]!)
      const directView = viewerEl()!
      const openFileButton = buttonByText(directView, /^Open file$/)!
      for (const [shiftKey, count, mode] of [[false, 1, {}], [true, 2, { mode: 'pinned' }]] as const) {
        await actClick(buttonByText(directView, /^Open file$/), { shiftKey })
        await waitForCondition(() => fileCalls.length === count)
        const { source, onPromote, ...request } = fileCalls[count - 1]!
        assert.ok(source === openFileButton && typeof onPromote === 'function')
        assert.deepEqual(request, { conversationId: 12, path: 'packages/ui/src/primitives/roving-nav.ts', startLine: 1, ...mode })
        assert.ok((viewerEl() === null) === shiftKey)
      }
      assert.equal(chips[0]!.getAttribute('aria-expanded'), 'false')

      // 关闭按钮收起直达详情并把焦点还给触发它的 chip
      await actClick(chips[1]!)
      await actClick(actionButton(viewerEl()!, 'Close'))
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
  const { store: singleStore } = touchedFileWorkbench()
  const singleTurn: Parameters<typeof AssistantTurnView>[0]['turn'] = {
    kind: 'assistant', key: 'turn:single', entryIds: [1301], live: false,
    segments: [{ kind: 'tool', key: 'tool:e0', tool: trace({ key: 'tool:e0', toolName: 'edit', input: { path: 'src/a.ts' }, presentationMeta: { ...validEditMeta([{ kind: 'add', newLine: 1, text: 'solo' }]), path: 'src/a.ts' } }) }],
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
  const { store, workbenchCalls } = touchedFileWorkbench()
  const conv = makeConversation({ id: 12, status: 'idle', cwd: '/repo' })
  const sheetEl = () => document.querySelector<HTMLElement>('.turn-touched-sheet[role="dialog"]')

  await withStoreRoot(store, multiFileTurn(conv), async ({ host }) => {
    const wrap = host.querySelector<HTMLDivElement>('.turn-touched-files-wrap')!
    const chips = [...host.querySelectorAll<HTMLButtonElement>('button.turn-touched-file-chip')]
    const allBtn = host.querySelector<HTMLButtonElement>('.turn-touched-head-all-btn')!
    Object.defineProperty(wrap, 'clientWidth', { configurable: true, value: 390 })

    // 窄容器：点击「全部」打开 MobileSheet（而非居中 ModalDialog），列出全部 8 个文件（主文件名 + 目录副行）
    await actClick(allBtn)
    const sheet = sheetEl()
    assert.ok(sheet !== null)
    await openSecondDiff(sheet)
    assert.equal(viewerPosition(sheet), '2/8')
    await actClick(actionButton(sheet, 'Next file'))
    assert.equal(viewerPosition(sheet), '3/8')
    const backBtn = actionButton(sheet, 'Back to file list')
    await actClick(backBtn)
    assert.ok(sheet.querySelector('.turn-touched-viewer-list') !== null)

    // 详情态按 Esc 返回列表而非关闭抽屉
    await actClick(diffRows(sheet)[2]!)
    assert.ok(sheet.querySelector('.turn-touched-viewer-detail') !== null)
    await actKey(sheet, 'Escape')
    assert.ok(sheetEl() !== null)
    assert.ok(sheet.querySelector('.turn-touched-viewer-list') !== null)

    // 从列表点 View changes 关闭抽屉并跳转变更检查器
    await actClick(actionButton(sheet, 'View changes'))
    assert.ok(sheetEl() === null)
    assert.deepEqual(workbenchCalls[0], { tab: 'plugin:builtin:changes/changes', conversationId: 12, params: { scope: 'turn', turnEntryId: '1201' } })

    // 窄容器直接点文件 chip：打开 MobileSheet 直达该文件 diff（而非居中弹窗或拉长时间线），左右键同样翻页
    await actClick(chips[0]!)
    const directSheet = sheetEl()
    assert.ok(directSheet !== null)
    assert.ok(host.querySelector('.turn-touched-diff-panel') === null && document.querySelector('.turn-touched-viewer-modal') === null)
    assert.match(directSheet.textContent ?? '', /change-0/)
    await actKey(directSheet, 'ArrowRight')
    assert.equal(viewerPosition(directSheet), '2/8')
    await actClick(actionButton(directSheet, 'View changes'))
    assert.ok(sheetEl() === null)
    assert.deepEqual(workbenchCalls[1], { tab: 'plugin:builtin:changes/changes', conversationId: 12, params: { scope: 'turn', turnEntryId: '1201', file: 'packages/ui/src/index.ts' } })

    // CloseWatcher 返回手势：列表钻入详情退两步，时间线 chip 直达一步直关
    const origCloseWatcher = (window as unknown as { CloseWatcher?: unknown }).CloseWatcher
    const watchers = new Set<FakeCloseWatcher>()
    class FakeCloseWatcher extends EventTarget {
      onclose: ((ev: Event) => void) | null = null
      oncancel: ((ev: Event) => void) | null = null
      constructor() { super(); watchers.add(this) }
      destroy() { watchers.delete(this) }
      close() {
        if (!watchers.delete(this)) return
        const event = new Event('close')
        this.onclose?.(event)
        this.dispatchEvent(event)
      }
    }
    const fireBack = async () => {
      assert.equal(watchers.size, 1)
      await act(async () => { [...watchers][0]!.close(); await flushMacrotask(0) })
    }
    const closeSheet = async () => {
      await fireBack()
      assert.ok(sheetEl() === null)
      assert.equal(watchers.size, 0)
    }
    Object.defineProperty(window, 'CloseWatcher', { configurable: true, writable: true, value: FakeCloseWatcher })
    const mm = mockMatchMedia((query) => query.includes('max-width'))
    try {
      // Path A: 全部 -> 文件详情 -> 第一次返回列表 -> 第二次关抽屉（共享单个 LIFO CloseWatcher）
      await actClick(allBtn)
      assert.equal(watchers.size, 1)
      const sheetA = sheetEl()!
      await actClick(diffRows(sheetA)[1]!)
      assert.ok(sheetA.querySelector('.turn-touched-viewer-detail') !== null)
      await fireBack()
      assert.ok(sheetEl() !== null)
      assert.ok(sheetA.querySelector('.turn-touched-viewer-list') !== null)
      await closeSheet()

      // Path B: 时间线文件 chip 直达 diff -> 一次返回直接关抽屉
      await actClick(chips[0]!)
      assert.ok(document.querySelector('.turn-touched-viewer-detail') !== null)
      await closeSheet()

      // Path C: 直达 diff -> 点 ‹ 回列表 -> 再选文件 -> 恢复先回列表再关抽屉
      await actClick(chips[0]!)
      const sheetC = sheetEl()!
      await actClick(actionButton(sheetC, 'Back to file list'))
      await actClick(diffRows(sheetC)[2]!)
      await fireBack()
      assert.ok(sheetC.querySelector('.turn-touched-viewer-list') !== null)
      await closeSheet()
    } finally {
      if (origCloseWatcher === undefined) delete (window as unknown as { CloseWatcher?: unknown }).CloseWatcher
      else Object.defineProperty(window, 'CloseWatcher', { configurable: true, writable: true, value: origCloseWatcher })
      mm.restore()
    }
  })
})

test.each([false, true])('TurnProcess/TraceRow：步骤详情支持上下步切换、关闭回焦与独立工具行（窄栏 %s）', async (compact) => {
  const detailClass = compact ? 'helmx-mobile-sheet' : 'helmx-modal-lg'
  const store = makeTestStore({ locale: 'en' })
  const steps: Parameters<typeof ProcessFixture>[0]['steps'] = [
    { kind: 'thinking', thinking: { key: 'th:1', text: 'Analyze root cause carefully.', active: false } },
    { kind: 'tool', tool: trace({ key: 't:bash1', toolName: 'bash', input: { command: 'pnpm verify' }, resultText: 'all checks passed', status: 'done', durationMs: 1200 }) },
    { kind: 'tool', tool: trace({ key: 't:bash2', toolName: 'bash', input: { command: 'exit 1' }, resultText: 'boom error', status: 'error', isError: true, durationMs: 300 }) },
  ]

  await withStoreRoot(store, e(ProcessFixture, { steps, active: false, conversationId: 15 }), async ({ host }) => {
    const groupEl = host.querySelector<HTMLElement>('.trace-process-group')!
    await actClick(groupEl.querySelector(SUMMARY_BTN_SEL))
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
    await actClick(actionButton(sheet, 'Next step'))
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

  // 单思考 TurnProcess：点击根节点直达 MobileSheet
  const singleSteps: Parameters<typeof ProcessFixture>[0]['steps'] = [
    { kind: 'thinking', thinking: { key: 'th:single', text: 'Solo reasoning trace.', active: false } },
  ]
  await withStoreRoot(store, e(ProcessFixture, { steps: singleSteps, active: false, conversationId: 16 }), async ({ host }) => {
    const groupEl = host.querySelector<HTMLElement>('.trace-process-group')!
    await actClick(groupEl.querySelector(SUMMARY_BTN_SEL))
    Object.defineProperty(groupEl.querySelector('.trace-group-steps .helmx-timeline-row-container'), 'clientWidth', { configurable: true, value: compact ? 380 : 800 })
    const rootBtn = groupEl.querySelector<HTMLButtonElement>('.trace-group-steps button.helmx-timeline-row-body')!
    await actClick(rootBtn)
    const sheet = findDetail()!
    assert.ok(sheet?.classList.contains(detailClass) && groupEl.querySelector('.thinking-expanded-body') === null)
    assert.ok(sheet.querySelector('.helmx-timeline-detail-position') === null)
    assert.match(sheet.textContent ?? '', /Solo reasoning trace/)
    await actClick(actionButton(sheet, 'Close'))
    assert.ok(findDetail() === null)
  })

  // 独立 TraceRow（非 TurnProcess 内）：紧凑态同样弹出 MobileSheet
  await withStoreRoot(store, e(TraceRow, { tool: trace({ key: 't:solo', toolName: 'read', input: { path: 'src/a.ts' }, resultText: 'const x = 1', status: 'done' }), conversationId: 17 }), async ({ host }) => {
    const rowEl = host.firstElementChild as HTMLElement
    Object.defineProperty(rowEl.querySelector('.helmx-timeline-row-container'), 'clientWidth', { configurable: true, value: compact ? 360 : 800 })
    await actClick(rowButton(rowEl))
    const sheet = findDetail()!
    assert.ok(sheet?.classList.contains(detailClass) && rowEl.querySelector('.trace-expanded-body') === null)
    assert.match(sheet.textContent ?? '', /const x = 1/)
    await actClick(actionButton(sheet, 'Close'))
    assert.ok(findDetail() === null)
  })
})
