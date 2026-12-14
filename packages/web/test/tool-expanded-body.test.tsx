/**
 * 宿主内置工具展开体与 TraceRow / StepGroup / ConversationTimeline 端到端回归（happy-dom）。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationEntry, ConversationLive, ToolViewProps } from '@helmx/protocol'
import type { FoldableStep, ToolTrace } from '../src/conversation/timeline-model.js'
import { resetServerClock } from '../src/lib/server-clock.js'
import {
  actClick,
  buttonByText,
  ensureHappyDom,
  waitForCondition,
  withMountedRoot,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
import { makeConversation, makePlugin, makeTestStore } from './helpers/fixtures.js'
import { readHostStyles } from './helpers/host-styles.js'

const e = React.createElement
ensureHappyDom()

const { HostStoreProviders } = await import('./helpers/host-store.js')
const { resetPluginClientCache, seedPluginClientModule } = await import('../src/lib/plugin-client.js')
const { useTimelineToolCalls } = await import('@helmx/plugin-client')
const { StatusLight, TimelineRow, TimelineRowAction } = await import('@helmx/ui')
const { ConversationTimeline } = await import('../src/conversation/ConversationTimeline.js')
const { ToolExpandedBody } = await import('../src/conversation/ToolExpandedBody.js')
const { TraceRow, StepGroup } = await import('../src/conversation/TimelineRows.js')
const { AssistantTurnView } = await import('../src/conversation/AssistantTurn.js')
const { useTurnTouchedFiles } = await import('../src/conversation/turn-touched-files-context.js')
const { bashBodyData, inputKvEntries } = await import('../src/conversation/tool-body-model.js')

const store = makeTestStore()
const modalCalls: Array<{ kind: string; artifactId?: string }> = []
;(store.actions as unknown as { setActiveModal: (m: { kind: string; artifactId?: string }) => void }).setActiveModal =
  (m) => {
    modalCalls.push({ kind: m.kind, artifactId: m.artifactId })
  }
;(store.actions as unknown as { openArtifactPreview: (o: { artifactId: string }) => void }).openArtifactPreview = (
  o,
) => {
  modalCalls.push({ kind: 'artifact-preview', artifactId: o.artifactId })
}
;(store.actions as unknown as { openFilePreview: () => void }).openFilePreview = () => {
  modalCalls.push({ kind: 'workspace-file' })
}

const bodyUi = (tool: ToolTrace) =>
  e(HostStoreProviders, { value: store }, e(ToolExpandedBody, { tool, conversationId: 1 }))
const rowUi = (tool: ToolTrace, defaultOpen = false) =>
  e(HostStoreProviders, { value: store }, e(TraceRow, { tool, conversationId: 1, defaultOpen }))
const stepGroupUi = (steps: FoldableStep[], active = false) =>
  e(HostStoreProviders, { value: store }, e(StepGroup, { steps, active, conversationId: 1 }))
const trace = (overrides: Partial<ToolTrace> = {}): ToolTrace => ({
  key: 't1',
  toolName: 'bash',
  status: 'done',
  isError: false,
  ...overrides,
})
const preLineCount = (host: HTMLElement, selector: string) =>
  host.querySelector(selector)?.textContent?.split('\n').length ?? 0

function validEditMeta(rows: unknown[] = [], truncated = false): Record<string, unknown> {
  return {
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
  }
}

async function withMockClipboard(fn: (readCopied: () => string) => Promise<void>): Promise<void> {
  let copied = ''
  const orig = Object.getOwnPropertyDescriptor(globalThis.navigator, 'clipboard')
  Object.defineProperty(globalThis.navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        copied = text
      },
    },
  })
  try {
    await fn(() => copied)
  } finally {
    if (orig !== undefined) Object.defineProperty(globalThis.navigator, 'clipboard', orig)
    else delete (globalThis.navigator as unknown as Record<string, unknown>).clipboard
  }
}

async function withHostStyles<T>(el: React.ReactElement, fn: (m: MountedDomRoot) => Promise<T>): Promise<T> {
  const style = document.createElement('style')
  style.textContent = readHostStyles()
  document.head.appendChild(style)
  try {
    return await withMountedRoot(el, fn)
  } finally {
    style.remove()
  }
}

const SUMMARY_BTN_SEL =
  '.trace-group > .helmx-timeline-row-container .helmx-timeline-row button.helmx-timeline-row-body'

// ---------------------------------------------------------------------------
// edit
// ---------------------------------------------------------------------------

test('edit running：显示Pending change hunks，不带文件行号', async () => {
  await withMountedRoot(
    bodyUi(
      trace({
        toolName: 'edit',
        status: 'running',
        input: { path: '/a.ts', oldText: 'const a = 1\nrest', newText: 'const a = 2\nrest' },
      }),
    ),
    async ({ host, rerender }) => {
      assert.match(host.textContent ?? '', /Pending change hunks/)
      assert.equal(host.querySelectorAll('.trace-diff-num').length, 0)
      assert.ok(host.querySelector('.trace-diff-pending'))
      assert.ok(host.textContent?.includes('−') && host.textContent?.includes('+'))

      await rerender(
        bodyUi(
          trace({
            toolName: 'edit',
            status: 'running',
            input: {
              path: '/batch.ts',
              edits: [
                { oldText: 'const a = 1', newText: 'const a = 2' },
                { oldText: 'const b = 10', newText: 'const b = 20' },
              ],
            },
          }),
        ),
      )
      assert.match(host.textContent ?? '', /Pending change hunks/)
      assert.ok(host.querySelector('.trace-diff-pending'))
      assert.match(host.textContent ?? '', /const b = 20/)
    },
  )
})

test('edit pending → success：完成且元数据合法后切换为内核真实差异（真实行号）', async () => {
  const input = { path: '/a.ts', oldText: 'const a = 1', newText: 'const a = 2' }
  await withMountedRoot(bodyUi(trace({ toolName: 'edit', status: 'running', input })), async ({ host, rerender }) => {
    assert.match(host.textContent ?? '', /Pending change hunks/)
    await rerender(
      bodyUi(
        trace({
          toolName: 'edit',
          status: 'done',
          input,
          presentationMeta: validEditMeta([
            { kind: 'context', oldLine: 9, newLine: 9, text: 'function f() {' },
            { kind: 'remove', oldLine: 10, text: '  const a = 1' },
            { kind: 'add', newLine: 10, text: '  const a = 2' },
            { kind: 'context', oldLine: 11, newLine: 11, text: '}' },
          ]),
        }),
      ),
    )
    assert.match(host.textContent ?? '', /Applied diff/)
    assert.match(host.textContent ?? '', /\/abs\/x\.ts/)
    assert.ok([...host.querySelectorAll('.trace-diff-num')].map((n) => n.textContent).includes('10'))
    assert.ok(host.querySelector('.trace-diff-row-remove'))
    assert.ok(host.querySelector('.trace-diff-row-add'))
    assert.ok(host.querySelector('.trace-diff-row-context'))
    assert.ok(host.querySelector('.trace-diff-pending') === null)
  })
})

test('edit completed with artifactId: renders applied diff cleanly alongside open-artifact button', async () => {
  modalCalls.length = 0
  await withMountedRoot(
    bodyUi(
      trace({
        toolName: 'edit',
        status: 'done',
        input: { path: '/a.ts', oldText: 'const a = 1', newText: 'const a = 2', artifact: true },
        presentationMeta: {
          ...validEditMeta([
            { kind: 'context', oldLine: 9, newLine: 9, text: 'function f() {' },
            { kind: 'remove', oldLine: 10, text: '  const a = 1' },
            { kind: 'add', newLine: 10, text: '  const a = 2' },
          ]),
          artifactId: 'art-edit-1',
        },
        artifactRef: 'art-edit-1',
      }),
    ),
    async ({ host }) => {
      assert.match(host.textContent ?? '', /Applied diff/)
      assert.ok(host.querySelector('.callout-error') === null)
      assert.ok(host.querySelector('.trace-diff-row-add') !== null)
      const artifactBtn = buttonByText(host, /^Open full artifact$/)
      assert.equal(artifactBtn.title, 'art-edit-1')
      assert.equal(artifactBtn.classList.contains('btn-inline'), true)
      await actClick(artifactBtn)
      assert.deepEqual(modalCalls[0], { kind: 'artifact-preview', artifactId: 'art-edit-1' })
    },
  )
})

test('edit failure：错误与请求的变更片段（执行失败不判定文件已变），绝不显示已应用差异', async () => {
  await withMountedRoot(
    bodyUi(
      trace({
        toolName: 'edit',
        status: 'error',
        isError: true,
        input: { path: '/a.ts', oldText: 'x', newText: 'y' },
        resultText: 'edit_failed: oldText 在 /a.ts 中出现 2 次（需唯一匹配）',
        presentationMeta: validEditMeta([{ kind: 'add', newLine: 1, text: '伪造' }]),
      }),
    ),
    async ({ host }) => {
      assert.match(host.textContent ?? '', /edit_failed: oldText 在 \/a\.ts 中出现 2 次/)
      assert.match(host.textContent ?? '', /Requested change hunks \(execution failed; file state undetermined\)/)
      assert.doesNotMatch(host.textContent ?? '', /Applied diff/)
      assert.ok(host.querySelector('.trace-diff-num') === null)
      assert.ok(host.textContent?.includes('/a.ts'))
    },
  )
})

test('edit 成功但元数据缺失/非法：显式诊断并默认展开原始数据，不伪造差异', async () => {
  await withMountedRoot(
    bodyUi(
      trace({
        toolName: 'edit',
        input: { path: '/a.ts', oldText: 'x', newText: 'y' },
        presentationMeta: { path: '/a.ts', nodeId: 'local', replaced: true },
        resultText: 'edit_ok: /a.ts（节点 local）',
      }),
    ),
    async ({ host }) => {
      assert.match(host.textContent ?? '', /missing or invalid/)
      assert.ok(host.querySelector('.trace-diff') === null)
      const rawBtn = host.querySelector<HTMLElement>('.trace-raw .btn-inline')
      assert.equal(rawBtn?.getAttribute('aria-expanded'), 'true')
      assert.match(host.textContent ?? '', /"oldText": "x"/)
      assert.match(host.textContent ?? '', /edit_ok: \/a\.ts/)
    },
  )
})

test('edit unknown：与 running/done/error 区分，不虚构执行状态', async () => {
  await withMountedRoot(
    bodyUi(trace({ toolName: 'edit', status: 'unknown', input: { path: '/a.ts', oldText: 'x', newText: 'y' } })),
    async ({ host }) => {
      assert.match(host.textContent ?? '', /Result unknown/)
      assert.doesNotMatch(host.textContent ?? '', /Pending change hunks/)
      assert.doesNotMatch(host.textContent ?? '', /Applied diff/)
    },
  )
})

test('edit 已应用差异：单删单增行对词级加深', async () => {
  await withMountedRoot(
    bodyUi(
      trace({
        toolName: 'edit',
        input: { path: '/a.ts', oldText: 'x', newText: 'y' },
        presentationMeta: validEditMeta([
          { kind: 'remove', oldLine: 10, text: '  const a = 1' },
          { kind: 'add', newLine: 10, text: '  const a = 2' },
        ]),
      }),
    ),
    async ({ host }) => {
      assert.ok(host.querySelector('.trace-diff-word-remove'))
      assert.ok(host.querySelector('.trace-diff-word-add'))
      assert.ok(host.querySelector('.trace-diff-content .trace-diff-word-add')?.textContent?.includes('2'))
      assert.equal(host.querySelector('.trace-diff-row-remove .trace-diff-content')?.textContent, '−  const a = 1')
      assert.equal(host.querySelector('.trace-diff-row-add .trace-diff-content')?.textContent, '+  const a = 2')
    },
  )
})

test('edit 服务端截断：如实提示不可取回；长差异折叠后可展开全部已传行', async () => {
  const rows = Array.from({ length: 40 }, (_, i) =>
    i % 2 === 0
      ? { kind: 'remove' as const, oldLine: i + 1, text: `old ${i}` }
      : { kind: 'add' as const, newLine: i, text: `new ${i}` },
  )
  await withMountedRoot(
    bodyUi(
      trace({
        toolName: 'edit',
        input: { path: '/a.ts', oldText: 'x', newText: 'y' },
        presentationMeta: validEditMeta(rows, true),
      }),
    ),
    async ({ host }) => {
      assert.match(host.textContent ?? '', /cannot be recovered by expanding/)
      assert.equal(host.querySelectorAll('.trace-diff-row').length, 32)
      await actClick(buttonByText(host, 'Expand remaining'))
      assert.equal(host.querySelectorAll('.trace-diff-row').length, 40)
      const collapse = host.querySelector<HTMLButtonElement>('.trace-diff-more')!
      assert.match(collapse.textContent ?? '', /Collapse/)
      await actClick(collapse)
      assert.equal(host.querySelectorAll('.trace-diff-row').length, 32)
    },
  )
})

test('edit 大输入超预算：明确提示跳过差异计算，保留原始参数入口', async () => {
  const huge = 'x'.repeat(70_000)
  await withMountedRoot(
    bodyUi(trace({ toolName: 'edit', status: 'running', input: { path: '/big.txt', oldText: huge, newText: 'y' } })),
    async ({ host }) => {
      assert.match(host.textContent ?? '', /Hunk diff not computed/)
      assert.ok(host.querySelector('.trace-diff') === null)
      await actClick(host.querySelector<HTMLElement>('.trace-raw .btn-inline'))
      assert.match(host.textContent ?? '', /"oldText"/)
    },
  )
})

// ---------------------------------------------------------------------------
// write / read / bash
// ---------------------------------------------------------------------------

test('write：默认前 12 行 + 共 N 行 + 展开全部 + 复制完整源码', async () => {
  await withMockClipboard(async (readCopied) => {
    const content = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n')
    await withMountedRoot(
      bodyUi(trace({ toolName: 'write', status: 'running', input: { path: '/s/a.ts', content } })),
      async ({ host }) => {
        assert.match(host.textContent ?? '', /Pending write/)
        assert.equal(preLineCount(host, '.trace-code-sec pre'), 12)
        const expand = buttonByText(host, 'Expand all')
        assert.match(expand.textContent ?? '', /Expand all \(20 lines\)/)
        await actClick(expand)
        assert.equal(preLineCount(host, '.trace-code-sec pre'), 20)
        await actClick(buttonByText(host, 'Copy source'))
        assert.equal(readCopied(), content)
      },
    )
  })
})

test('write：失败显示执行失败与错误详情（不断言未写入）；成功显示写入内容与字节事实', async () => {
  await withMountedRoot(
    bodyUi(
      trace({
        toolName: 'write',
        status: 'error',
        isError: true,
        input: { path: '/s/a.ts', content: 'x' },
        resultText: 'write_failed: node_offline: 节点 n1 离线',
      }),
    ),
    async ({ host, rerender }) => {
      assert.match(host.textContent ?? '', /Write content \(execution failed\)/)
      assert.match(host.textContent ?? '', /write_failed/)
      assert.match(host.textContent ?? '', /\/s\/a\.ts/)

      await rerender(
        bodyUi(
          trace({
            toolName: 'write',
            input: { path: '/s/a.ts', content: 'x' },
            presentationMeta: { path: '/s/a.ts', nodeId: 'local', bytesWritten: 1024 },
          }),
        ),
      )
      assert.match(host.textContent ?? '', /Write content/)
      assert.match(host.textContent ?? '', /wrote 1\.0 KiB/)
    },
  )
})

test('read：spill 输出不做源码高亮并保留产物入口；普通结果按路径语言高亮', async () => {
  const spillText = 'head line\n…[输出超长，已截断…]\n[Artifact] id=abc-1 path=x（调用工具 read_artifact 获取全文）'
  await withMountedRoot(
    bodyUi(
      trace({
        toolName: 'read',
        input: { path: 'src/big.log' },
        resultText: spillText,
        presentationMeta: { path: '/abs/src/big.log', nodeId: 'local' },
        artifactRef: 'abc-1',
      }),
    ),
    async ({ host, rerender }) => {
      assert.match(host.textContent ?? '', /with artifact references/)
      assert.match(host.textContent ?? '', /Showing a head preview only; full content is saved as an artifact\./)
      assert.ok(host.querySelector('.trace-code-sec') === null)
      const artifactBtn = buttonByText(host, /^Open full artifact$/)
      assert.equal(artifactBtn.title, 'abc-1')
      assert.equal(artifactBtn.classList.contains('btn-inline'), true)
      modalCalls.length = 0
      await actClick(artifactBtn)
      assert.equal(modalCalls[0]?.artifactId, 'abc-1')

      await rerender(
        bodyUi(
          trace({
            toolName: 'read',
            input: { path: 'src/big.log' },
            resultText: spillText,
            resultTruncation: { truncated: true, totalLines: 120 },
            resultEntryId: '42',
            presentationMeta: { path: '/abs/src/big.log', nodeId: 'local' },
            artifactRef: 'abc-1',
          }),
        ),
      )
      assert.match(
        host.textContent ?? '',
        /Output too long; full content saved as an artifact — showing a short preview/,
      )
      assert.doesNotMatch(host.textContent ?? '', /Showing a head preview only/)

      await rerender(
        bodyUi(
          trace({
            toolName: 'read',
            input: { path: 'src/x.py' },
            resultText: 'print("hi")\n',
            presentationMeta: { path: '/abs/src/x.py', nodeId: 'local' },
          }),
        ),
      )
      assert.match(host.textContent ?? '', /Read result/)
      assert.ok(host.querySelector('.trace-code-sec pre'))
      assert.equal(preLineCount(host, '.trace-code-sec pre'), 1)

      await rerender(
        bodyUi(
          trace({
            toolName: 'read',
            input: { path: 'diagram.png' },
            resultText: '[image: image/png]',
            resultTruncation: { truncated: true, totalChars: 4096, totalLines: 1 },
            presentationMeta: { path: '/abs/diagram.png', nodeId: 'local', mimeType: 'image/png' },
          }),
        ),
      )
      assert.match(host.textContent ?? '', /Image attachment/)
      assert.match(host.textContent ?? '', /image\/png/)
      assert.doesNotMatch(host.textContent ?? '', /Expand full text/)
      assert.ok(host.querySelector('.trace-code-sec') === null)

      await rerender(
        bodyUi(
          trace({
            toolName: 'read',
            input: { path: 'diagram.png' },
            presentationMeta: { path: '/abs/diagram.png', nodeId: 'local', imageUnsupportedByModel: 'text-only-1' },
          }),
        ),
      )
      assert.match(host.textContent ?? '', /text-only-1/)
    },
  )
})

test('bash：命令可复制；输出默认尾 8 行、标注折叠前 N 行、可展开全部；退出码如实', async () => {
  await withMockClipboard(async (readCopied) => {
    const output = Array.from({ length: 20 }, (_, i) => `out ${i + 1}`).join('\n')
    await withMountedRoot(
      bodyUi(
        trace({
          toolName: 'bash',
          input: { command: 'pnpm test --filter @helmx/web' },
          resultText: output,
          presentationMeta: { ok: false, exitCode: 2, timedOut: false },
        }),
      ),
      async ({ host }) => {
        assert.match(host.querySelector('.trace-cmd-head code')?.textContent ?? '', /pnpm test --filter @helmx\/web/)
        assert.match(host.textContent ?? '', /Exit code 2\(non-zero\)/)
        const outPre = [...host.querySelectorAll('pre')]
          .filter((p) => p.closest('.trace-cmd-head') === null)
          .find((p) => p.textContent?.includes('out 20'))
        assert.ok(outPre)
        assert.equal(outPre.textContent?.split('\n').length, 8)
        assert.match(host.textContent ?? '', /12 lines collapsed above/)
        assert.ok(host.textContent?.includes('out 20') && !host.textContent?.includes('out 5'))
        await actClick(buttonByText(host, 'Expand all'))
        assert.ok(host.textContent?.includes('out 5'))
        await actClick(host.querySelector<HTMLButtonElement>('.trace-cmd-head button'))
        assert.equal(readCopied(), 'pnpm test --filter @helmx/web')
      },
    )
  })
})

test('bash：运行中无输出如实提示，不伪造输出', async () => {
  await withMountedRoot(
    bodyUi(trace({ toolName: 'bash', status: 'running', input: { command: 'sleep 1' } })),
    async ({ host }) => {
      assert.match(host.textContent ?? '', /Executing; no output yet/)
    },
  )
})

test('bash：非零退出且仅含合成空输出标记时，去重不渲染多余 pre 代码块；真实输出或不同文本仍保留', async () => {
  const syntheticTrace = trace({
    toolName: 'bash',
    status: 'error',
    isError: true,
    input: { command: 'exit 7' },
    resultText: '[exit code 7 (no output)]',
    presentationMeta: { ok: false, exitCode: 7, timedOut: false, nodeId: 'local', cwd: '/repo' },
  })
  const parsed = bashBodyData(syntheticTrace)
  assert.equal(parsed.output, undefined)
  assert.equal(parsed.exitCode, 7)

  await withMountedRoot(bodyUi(syntheticTrace), async ({ host, rerender }) => {
    assert.match(host.textContent ?? '', /Exit code 7\(non-zero\)/)
    assert.match(host.textContent ?? '', /\(no output\)/)
    assert.equal(host.querySelectorAll('pre').length, 0)
    assert.equal([...host.querySelectorAll('button')].some((b) => b.textContent?.includes('Copy output')), false)

    await actClick(host.querySelector<HTMLButtonElement>('.trace-raw .btn-inline'))
    assert.match(host.textContent ?? '', /\[exit code 7 \(no output\)\]/)

    const realWithNewline = trace({
      toolName: 'bash',
      status: 'error',
      isError: true,
      input: { command: 'echo "[exit code 7 (no output)]"; exit 7' },
      resultText: '[exit code 7 (no output)]\n',
      presentationMeta: { ok: false, exitCode: 7, timedOut: false },
    })
    assert.equal(bashBodyData(realWithNewline).output, '[exit code 7 (no output)]\n')
    await rerender(bodyUi(realWithNewline))
    assert.equal(host.querySelectorAll('.code-block-pre').length > 0, true)
  })
})

// ---------------------------------------------------------------------------
// 通用工具 & TraceRow / StepGroup
// ---------------------------------------------------------------------------

test('通用工具：键值展示多行入参；原始数据展开保留完整 JSON 与原始输出', async () => {
  await withMountedRoot(
    bodyUi(
      trace({
        toolName: 'gate',
        input: { question: '是否继续部署？', options: ['继续', '终止'], context: 'step1\nstep2' },
        resultText: 'approved',
        presentationMeta: { decision: '继续' },
      }),
    ),
    async ({ host }) => {
      assert.match(host.textContent ?? '', /是否继续部署？/)
      assert.ok(host.querySelector('.trace-kv'))
      const rawBtn = host.querySelector<HTMLElement>('.trace-raw .btn-inline')!
      assert.equal(rawBtn.getAttribute('aria-expanded'), 'false')
      await actClick(rawBtn)
      const text = host.textContent ?? ''
      assert.match(text, /"question": "是否继续部署？"/)
      assert.match(text, /"decision": "继续"/)
      assert.match(text, /approved/)
    },
  )
})

test('TraceRow：无插件接管时点击展开内置展开体，再点击收起', async () => {
  await withMountedRoot(rowUi(trace({
    toolName: 'bash',
    input: { command: 'ls' },
    resultText: 'a\nb',
  })), async ({ host }) => {
    const row = host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
    assert.equal(row.tagName, 'BUTTON')
    await actClick(row)
    assert.ok(host.querySelector('.trace-expanded-body'))
    assert.match(host.textContent ?? '', /Raw data/)
    await act(async () => {
      row.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      row.click()
    })
    assert.ok(host.querySelector('.trace-expanded-body') === null)
  })
})

test('TraceRow：运行中行右侧仅显示实时耗时秒表，无锚点留空不编造', async () => {
  resetServerClock()
  await withMountedRoot(rowUi(trace({
    status: 'running',
    startedAt: Date.now() - 120_000,
  })), async ({ host, rerender }) => {
    const right = host.querySelector('.helmx-timeline-row-trailing')
    assert.ok(right)
    assert.match(right.textContent ?? '', /^\d+m\d+s$/)
    assert.ok(right.querySelector('.tabular-nums'))

    await rerender(rowUi(trace({ status: 'running' })))
    assert.equal(host.querySelector('.helmx-timeline-row-trailing')?.textContent ?? '', '')

    await rerender(rowUi(trace({ status: 'done', durationMs: 1500 })))
    assert.match(host.querySelector('.helmx-timeline-row-trailing')?.textContent ?? '', /1\.5s/)
  })
})

test('TraceRow：tool.view inline 保留原始数据入口，不提供宿主专属展开体', async () => {
  await withMountedRoot(
    rowUi(
      trace({
        toolName: 'subagent',
        input: { prompt: '保留插件的原始输入' },
        resultText: '原始派工结果',
        toolView: { pluginId: 'builtin:workflow', spec: { id: 'subagent-view', toolNames: ['subagent'] } },
      }),
    ),
    async ({ host }) => {
      const row = host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
      assert.equal(row.tagName, 'BUTTON')
      assert.ok(host.querySelector('.trace-toolview'))
      await actClick(row)
      assert.ok(host.querySelector('.trace-expanded-body'))
      assert.ok(host.querySelector('.trace-tool-body') === null)
      assert.match(host.textContent ?? '', /保留插件的原始输入/)
      assert.match(host.textContent ?? '', /原始派工结果/)
    },
  )
})

test('TraceRow：单行统计 write 行数与 edit +N −N；无统计不渲染徽标', async () => {
  await withMountedRoot(rowUi(trace({
    toolName: 'write',
    input: { path: '/a', content: 'a\nb\nc' },
  })), async ({ host, rerender }) => {
    assert.match(host.querySelector('.trace-row-stats')?.textContent ?? '', /3 lines/)
    await rerender(
      rowUi(
        trace({
          toolName: 'edit',
          presentationMeta: validEditMeta([
            { kind: 'remove', oldLine: 2, text: 'a' },
            { kind: 'add', newLine: 2, text: 'b' },
            { kind: 'add', newLine: 3, text: 'c' },
          ]),
        }),
      ),
    )
    const editStats = host.querySelector('.trace-row-stats')
    assert.match(editStats?.textContent ?? '', /\+2/)
    assert.match(editStats?.textContent ?? '', /−1/)
    assert.match(editStats?.getAttribute('title') ?? '', /Applied diff/)

    await rerender(rowUi(trace({ toolName: 'bash', input: { command: 'ls' } })))
    assert.ok(host.querySelector('.trace-row-stats') === null)
  })
})

test('原型属性同名工具走通用展示，不误当作内置 React 组件', async () => {
  await withMountedRoot(
    bodyUi(trace({ toolName: 'toString', input: { query: '真实参数' }, resultText: '真实输出' })),
    async ({ host, rerender }) => {
      for (const toolName of ['toString', 'constructor', '__proto__']) {
        await rerender(bodyUi(trace({ toolName, input: { query: '真实参数' }, resultText: '真实输出' })))
        assert.match(host.textContent ?? '', /真实参数/)
        assert.match(host.textContent ?? '', /真实输出/)
      }
    },
  )
})

test('TraceRow：摘要完整渲染命令首行且不按字符数截断，宽度裁剪交给 CSS 省略', async () => {
  const longCommand = 'cd /root/code/helm && (ls -l /proc/[0-9]*/cwd 2>/dev/null | rg -c helm) && echo done'
  assert.ok(longCommand.length > 60)
  await withHostStyles(
    rowUi(trace({ toolName: 'bash', input: { command: `${longCommand}\n# 说明行不进摘要` } })),
    async ({ host }) => {
      const left = host.querySelector<HTMLElement>('.helmx-timeline-row-content')!
      const name = host.querySelector<HTMLElement>('.helmx-timeline-row-title')!
      const summary = host.querySelector<HTMLElement>('.helmx-timeline-row-summary')!
      assert.ok(left && name && summary)
      assert.equal(summary.textContent, longCommand)
      assert.equal(name.textContent, 'bash')

      const leftStyle = getComputedStyle(left)
      const nameStyle = getComputedStyle(name)
      const summaryStyle = getComputedStyle(summary)
      assert.equal(nameStyle.flexShrink, '0')
      assert.notEqual(nameStyle.textOverflow, 'ellipsis')
      assert.equal(nameStyle.whiteSpace, 'nowrap')
      assert.equal(summaryStyle.flexShrink, '1')
      assert.equal(summaryStyle.flexGrow, '1')
      assert.ok(summaryStyle.flexBasis === '0px' || summaryStyle.flexBasis === '0%')
      assert.ok(summaryStyle.minWidth === '0' || summaryStyle.minWidth === '0px')
      assert.equal(summaryStyle.textOverflow, 'ellipsis')
      assert.ok(leftStyle.minWidth === '0' || leftStyle.minWidth === '0px')
      assert.equal(leftStyle.flexWrap, 'nowrap')
      assert.equal(getComputedStyle(left.closest('.helmx-timeline-row-body')!).flexWrap, 'nowrap')
      assert.equal(summaryStyle.overflowX, 'clip')
      assert.notEqual(summaryStyle.overflowY, 'hidden')
    },
  )
})

test('TraceRow：公共行由真实按钮承接，四区顺序固定，chevron 位于 leading 区首位并随展开切换，result 区只放耗时文本', async () => {
  await withMountedRoot(
    rowUi(trace({ toolName: 'bash', status: 'done', durationMs: 120, input: { command: 'ls' }, resultText: 'ok' })),
    async ({ host, rerender }) => {
      const row = host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
      assert.equal(row.tagName, 'BUTTON')
      assert.equal(row.getAttribute('aria-expanded'), 'false')
      assert.deepEqual(
        [...row.children].map((el) => el.classList[0]),
        ['helmx-timeline-row-leading', 'helmx-timeline-row-content', 'helmx-timeline-row-result'],
      )
      const leadingEl = row.querySelector('.helmx-timeline-row-leading')
      assert.equal(leadingEl?.firstElementChild?.classList.contains('helmx-timeline-row-chevron'), true)
      assert.equal(leadingEl?.firstElementChild?.classList.contains('lucide-chevron-right'), true)
      assert.equal(leadingEl?.children[1]?.classList.contains('helmx-timeline-row-icon'), true)
      assert.ok(leadingEl?.children[1]?.querySelector('.lucide-check') !== null)
      assert.equal(
        row.querySelector('.helmx-timeline-row-content')?.firstElementChild?.classList.contains('helmx-timeline-row-title'),
        true,
      )
      const rightEl = row.querySelector('.helmx-timeline-row-trailing')
      assert.equal(rightEl?.textContent, '120ms')
      assert.equal(rightEl?.children.length, 0)
      assert.ok(rightEl?.parentElement?.classList.contains('helmx-timeline-row-result'))

      await actClick(row)
      assert.equal(row.getAttribute('aria-expanded'), 'true')
      assert.equal(rightEl?.textContent, '120ms')
      assert.equal(leadingEl?.firstElementChild?.classList.contains('lucide-chevron-down'), true)

      await rerender(rowUi(trace({ toolName: 'bash', status: 'unknown', isError: false })))
      assert.ok(host.querySelector('.helmx-timeline-row-trailing') === null)
      assert.equal(host.querySelector('.helmx-timeline-row-content .helmx-timeline-row-title')?.textContent, 'bash')
      const unknownLeading = host.querySelector('.helmx-timeline-row-leading')
      assert.equal(unknownLeading?.firstElementChild?.classList.contains('helmx-timeline-row-chevron'), true)
      assert.ok(unknownLeading?.children[1]?.querySelector('.lucide-circle') !== null)
    },
  )
})

test('ask_user 行：chevron 同样位于 leading 区首位，结果徽标进 result 区', async () => {
  await withMountedRoot(
    rowUi(
      trace({
        toolName: 'ask_user',
        status: 'done',
        input: { question: '继续采用方案 A 吗？' },
        presentationMeta: { title: '继续采用方案 A 吗？', questionCount: 1, outcome: 'answered' },
      }),
    ),
    async ({ host }) => {
      const row = host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
      assert.ok(row !== null && row.tagName === 'BUTTON')
      assert.equal(row.getAttribute('aria-expanded'), 'false')
      const nameParts =
        (row.getAttribute('aria-labelledby') ?? '').split(' ').map((id) => document.getElementById(id)?.textContent ?? '')
      assert.deepEqual(nameParts, ['Question', '继续采用方案 A 吗？', 'Replied'])
      const leadingEl = row.querySelector('.helmx-timeline-row-leading')
      assert.equal(leadingEl?.firstElementChild?.classList.contains('helmx-timeline-row-chevron'), true)
      assert.equal(leadingEl?.firstElementChild?.classList.contains('lucide-chevron-right'), true)
      assert.match(row.querySelector('.helmx-timeline-row-content')?.textContent ?? '', /继续采用方案 A 吗？/)
      const rightEl = row.querySelector('.helmx-timeline-row-status')
      assert.ok(rightEl !== null && rightEl.querySelector('.helmx-timeline-row-chevron') === null &&
        rightEl.querySelector('.badge') !== null)
      await actClick(row)
      assert.equal(row.getAttribute('aria-expanded'), 'true')
      assert.equal(leadingEl?.firstElementChild?.classList.contains('lucide-chevron-down'), true)
    },
  )
})

test('StepGroup：含失败工具时默认收敛并展示失败徽标与总耗时；手动展开子行后可见失败输出', async () => {
  const steps: FoldableStep[] = [
    { kind: 'thinking', thinking: { key: 'th1', text: '先检查环境' } },
    {
      kind: 'tool',
      tool: trace({ key: 't1', toolName: 'read', status: 'done', durationMs: 120, input: { path: '/a' } }),
    },
    {
      kind: 'tool',
      tool: trace({
        key: 't2',
        toolName: 'bash',
        status: 'error',
        isError: true,
        durationMs: 1380,
        input: { command: 'pnpm test' },
        resultText: 'exit 1',
      }),
    },
  ]
  await withMountedRoot(stepGroupUi(steps, false), async ({ host }) => {
    const summaryBtn = host.querySelector<HTMLButtonElement>(SUMMARY_BTN_SEL)!
    const summaryRoot = summaryBtn.closest<HTMLElement>('.helmx-timeline-row')!
    // 普通命令失败默认保持主组收敛，展示精简摘要、失败徽标与总耗时
    assert.equal(summaryBtn.getAttribute('aria-expanded'), 'false')
    assert.equal(summaryRoot.hasAttribute('data-error'), true)
    assert.match(summaryBtn.textContent ?? '', /Thinking and execution \(3 steps\)/)
    const nameParts =
      (summaryBtn.getAttribute('aria-labelledby') ?? '').split(' ').map((id) => document.getElementById(id)?.textContent ?? '')
    assert.deepEqual(nameParts, ['Thinking and execution (3 steps)', 'bash failed · read · bash', '1 failed', '1.5s'])
    assert.equal(summaryBtn.querySelector('.helmx-timeline-row-status .badge')?.textContent, '1 failed')
    assert.equal(summaryBtn.querySelector('.helmx-timeline-row-trailing.tabular-nums')?.textContent, '1.5s')
    assert.equal(summaryBtn.querySelectorAll('.helmx-timeline-row-trailing').length, 1)
    assert.doesNotMatch(summaryBtn.textContent ?? '', /Model|Tools/)
    assert.ok(host.querySelector('.trace-group-steps') === null)

    // 点击主组展开：失败子行仍默认收敛但显式标记 Failed，暂不自动展开详细错误输出
    await actClick(summaryBtn)
    assert.equal(summaryBtn.getAttribute('aria-expanded'), 'true')
    assert.equal(summaryRoot.hasAttribute('data-error'), false)
    assert.ok(summaryBtn.querySelector('.helmx-timeline-row-status') === null)
    const failedRow = host.querySelector<HTMLElement>('.trace-group-steps .helmx-timeline-row[data-error]')!
    assert.ok(failedRow !== null)
    const failedBtn = failedRow.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
    assert.equal(failedBtn.getAttribute('aria-expanded'), 'false')
    assert.equal(failedBtn.querySelector('.helmx-timeline-row-status .badge')?.textContent, 'Failed')
    assert.equal(failedBtn.querySelector('.helmx-timeline-row-trailing.tabular-nums')?.textContent, '1.4s')
    assert.doesNotMatch(host.querySelector('.trace-group-steps')?.textContent ?? '', /exit 1/)

    // 点击失败子行后展开详细错误内容
    await actClick(failedBtn)
    assert.equal(failedBtn.getAttribute('aria-expanded'), 'true')
    assert.match(host.querySelector('.trace-group-steps')?.textContent ?? '', /exit 1/)

    // 再次点击主组收起，恢复紧凑失败徽标与总耗时
    await actClick(summaryBtn)
    assert.equal(summaryBtn.getAttribute('aria-expanded'), 'false')
    assert.equal(summaryRoot.hasAttribute('data-error'), true)
    assert.equal(summaryBtn.querySelector('.helmx-timeline-row-status .badge')?.textContent, '1 failed')
  })
})

test('StepGroup: one total with localized timing details on hover and keyboard focus', async () => {
  const localeStore = makeTestStore({ locale: 'en' })
  const steps: FoldableStep[] = [
    { kind: 'thinking', thinking: { key: 'th1', text: 'Check the workspace', responseDurationMs: 3200 } },
    { kind: 'tool', tool: trace({ key: 't1', durationMs: 5000 }) },
    { kind: 'tool', tool: trace({ key: 't2', durationMs: 5000, status: 'error', isError: true }) },
  ]
  try {
    await withMountedRoot(
      e(HostStoreProviders, { value: localeStore }, e(StepGroup, { steps, active: false, conversationId: 1 })),
      async ({ host }) => {
        const summaryBtn = host.querySelector<HTMLButtonElement>(SUMMARY_BTN_SEL)!
        assert.equal(summaryBtn.getAttribute('aria-expanded'), 'false')
        assert.equal(summaryBtn.querySelector('.helmx-timeline-row-trailing')?.textContent, '13.2s')
        assert.equal(summaryBtn.querySelector('.helmx-timeline-row-status .badge')?.textContent, '1 failed')
        assert.doesNotMatch(summaryBtn.textContent ?? '', /Model|Tools/)
        assert.equal(summaryBtn.querySelectorAll('button').length, 0)
        assert.ok(document.querySelector('[role="tooltip"]') === null)

        await act(async () => {
          summaryBtn.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse' }))
        })
        await waitForCondition(() => document.querySelector('[role="tooltip"]') !== null)
        const details = document.querySelector('[role="tooltip"]')!
        assert.match(details.textContent ?? '', /Model 3\.2s/)
        assert.match(details.textContent ?? '', /Tools 10\.0s/)
        assert.match(details.textContent ?? '', /cumulative time, not elapsed time; parallel tools count separately/)
        assert.equal(summaryBtn.getAttribute('aria-expanded'), 'false')
        assert.equal(summaryBtn.getAttribute('aria-describedby'), details.id)

        await act(async () => {
          localeStore.setLocale('zh-CN')
        })
        assert.equal(summaryBtn.querySelector('.helmx-timeline-row-status .badge')?.textContent, '1 失败')
        assert.equal(summaryBtn.querySelector('.helmx-timeline-row-trailing')?.textContent, '13.2s')
        assert.doesNotMatch(summaryBtn.textContent ?? '', /模型|工具|含|项失败/)
        const zhDetails = document.querySelector('[role="tooltip"]')!
        assert.match(zhDetails.textContent ?? '', /模型 3\.2s/)
        assert.match(zhDetails.textContent ?? '', /工具 10\.0s/)
        assert.match(zhDetails.textContent ?? '', /累计耗时/)

        await actClick(summaryBtn)
        await waitForCondition(() => document.querySelector('[role="tooltip"]') === null)
        assert.equal(summaryBtn.getAttribute('aria-expanded'), 'true')
        await act(async () => {
          summaryBtn.focus()
        })
        await waitForCondition(() => document.querySelector('[role="tooltip"]') !== null)
        assert.match(document.querySelector('[role="tooltip"]')?.textContent ?? '', /模型 3\.2s/)
        assert.equal(summaryBtn.getAttribute('aria-expanded'), 'true')
      },
    )
  } finally {
    localStorage.removeItem('helmx:locale')
  }
})

test('StepGroup：进行中（active=true）不显示总耗时，手动收起在新增失败更新时保持收起，单思考步委派 ThinkingRow 不嵌套摘要', async () => {
  const steps: FoldableStep[] = [
    { kind: 'tool', tool: trace({ key: 't1', toolName: 'bash', status: 'error', isError: true, durationMs: 400 }) },
    { kind: 'tool', tool: trace({ key: 't2', toolName: 'read', status: 'running' }) },
  ]
  await withMountedRoot(stepGroupUi(steps, true), async ({ host, rerender }) => {
    const summaryBtn = host.querySelector<HTMLButtonElement>(SUMMARY_BTN_SEL)!
    assert.equal(summaryBtn.getAttribute('aria-expanded'), 'true')
    assert.match(summaryBtn.textContent ?? '', /Thinking and executing \(2 steps\)…/)
    assert.ok(summaryBtn.querySelector('.helmx-timeline-row-trailing') === null)
    assert.ok(summaryBtn.querySelector('.helmx-timeline-row-status') === null)
    const failedChildBtn = host.querySelector<HTMLButtonElement>(
      '.trace-group-steps .helmx-timeline-row[data-error] button.helmx-timeline-row-body',
    )!
    assert.equal(failedChildBtn.getAttribute('aria-expanded'), 'false')
    assert.equal(failedChildBtn.querySelector('.helmx-timeline-row-status .badge')?.textContent, 'Failed')

    await actClick(summaryBtn)
    assert.equal(summaryBtn.getAttribute('aria-expanded'), 'false')
    assert.equal(summaryBtn.querySelector('.helmx-timeline-row-status .badge')?.textContent, '1 failed')
    assert.ok(summaryBtn.querySelector('.helmx-timeline-row-trailing') === null)

    // 手动收起后即便后续步骤再次报错且组仍在进行中，也应保持手动收起覆盖
    await rerender(
      stepGroupUi(
        [
          steps[0]!,
          { kind: 'tool', tool: trace({ key: 't2', toolName: 'read', status: 'error', isError: true, durationMs: 100 }) },
          { kind: 'tool', tool: trace({ key: 't3', toolName: 'bash', status: 'running' }) },
        ],
        true,
      ),
    )
    assert.equal(summaryBtn.getAttribute('aria-expanded'), 'false')
    assert.equal(summaryBtn.querySelector('.helmx-timeline-row-status .badge')?.textContent, '2 failed')

    await rerender(
      stepGroupUi(
        [steps[0]!, { kind: 'tool', tool: trace({ key: 't2', toolName: 'read', status: 'done', durationMs: 100 }) }],
        false,
      ),
    )
    const settledBtn = host.querySelector<HTMLButtonElement>(SUMMARY_BTN_SEL)!
    assert.equal(settledBtn.getAttribute('aria-expanded'), 'false')
    assert.equal(settledBtn.querySelector('.helmx-timeline-row-trailing')?.textContent, '500ms')

    await rerender(stepGroupUi([{ kind: 'thinking', thinking: { key: 'only', text: '单步思路' } }], false))
    const singleBtn = host.querySelector<HTMLButtonElement>(SUMMARY_BTN_SEL)!
    assert.equal(singleBtn.querySelector('.helmx-timeline-row-title')?.textContent, 'Thinking')
    assert.ok(singleBtn.querySelector('.helmx-timeline-row-status') === null)
    assert.ok(singleBtn.querySelector('.helmx-timeline-row-trailing') === null)
  })
})

test('TraceRow：失败行默认不展开但显式展示失败徽标，点击展开错误输出，手动收起覆盖在后续更新中保留', async () => {
  const runningTool = trace({
    key: 'tr-1',
    toolName: 'bash',
    status: 'running',
    input: { command: 'pnpm test' },
  })
  await withMountedRoot(rowUi(runningTool, true), async ({ host, rerender }) => {
    const btn = host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
    assert.equal(btn.getAttribute('aria-expanded'), 'true')

    // 用户手动收起后，即使后续转入失败并更新结果，也应保留手动收起状态
    await actClick(btn)
    assert.equal(btn.getAttribute('aria-expanded'), 'false')

    await rerender(
      rowUi(
        trace({
          key: 'tr-1',
          toolName: 'bash',
          status: 'error',
          isError: true,
          durationMs: 250,
          input: { command: 'pnpm test' },
          resultText: 'assertion boom',
        }),
        true,
      ),
    )
    assert.equal(btn.getAttribute('aria-expanded'), 'false')
    assert.equal(btn.closest('.helmx-timeline-row')?.hasAttribute('data-error'), true)
    assert.equal(btn.querySelector('.helmx-timeline-row-status .badge')?.textContent, 'Failed')
    assert.equal(btn.querySelector('.helmx-timeline-row-trailing')?.textContent, '250ms')
    assert.ok(host.querySelector('.trace-expanded-body') === null)

    // 点击行后才展开错误详情
    await actClick(btn)
    assert.equal(btn.getAttribute('aria-expanded'), 'true')
    assert.match(host.querySelector('.trace-expanded-body')?.textContent ?? '', /assertion boom/)
  })

  // 普通失败行（defaultOpen=false）同样默认收敛、显式标 Failed，点击后展开错误内容
  await withMountedRoot(
    rowUi(
      trace({
        key: 'tr-2',
        toolName: 'bash',
        status: 'error',
        isError: true,
        durationMs: 420,
        input: { command: 'exit 2' },
        resultText: 'stderr detail',
      }),
    ),
    async ({ host }) => {
      const btn = host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
      assert.equal(btn.getAttribute('aria-expanded'), 'false')
      assert.equal(btn.closest('.helmx-timeline-row')?.hasAttribute('data-error'), true)
      assert.equal(btn.querySelector('.helmx-timeline-row-status .badge')?.textContent, 'Failed')
      assert.ok(host.querySelector('.trace-expanded-body') === null)

      await actClick(btn)
      assert.equal(btn.getAttribute('aria-expanded'), 'true')
      assert.match(host.querySelector('.trace-expanded-body')?.textContent ?? '', /stderr detail/)
    },
  )
})

// ---------------------------------------------------------------------------
// 时间线小卡片结构回归
// ---------------------------------------------------------------------------

function assertRowStructure(host: HTMLElement, expected: { title: string; elapsed: string; summary: string }): void {
  const row = host.querySelector<HTMLElement>('.helmx-timeline-row')!
  assert.ok(row !== null)
  const wrapper = row.parentElement!
  assert.ok(wrapper.classList.contains('helmx-timeline-row-container'))
  assert.equal(getComputedStyle(wrapper).containerType, 'inline-size')
  assert.notEqual(getComputedStyle(row).containerType, 'inline-size')
  const body = row.querySelector<HTMLElement>('.helmx-timeline-row-body')!
  assert.deepEqual(
    [...body.children].map((el) => el.classList[0]),
    ['helmx-timeline-row-leading', 'helmx-timeline-row-content', 'helmx-timeline-row-result'],
  )
  assert.ok(body.querySelector('.helmx-timeline-row-leading .helmx-timeline-row-chevron') !== null)
  const title = body.querySelector<HTMLElement>('.helmx-timeline-row-title')!
  assert.equal(title.textContent, expected.title)
  assert.equal(title.getAttribute('title'), null)
  const summary = body.querySelector<HTMLElement>('.helmx-timeline-row-summary')!
  assert.equal(summary.textContent, expected.summary)
  const trailing = body.querySelector<HTMLElement>('.helmx-timeline-row-result .helmx-timeline-row-trailing')!
  assert.equal(trailing.textContent, expected.elapsed)
  assert.ok([...trailing.querySelectorAll('*')].every((el) => el.classList.contains('tabular-nums')))

  const titleStyle = getComputedStyle(title)
  const trailingStyle = getComputedStyle(trailing)
  const summaryStyle = getComputedStyle(summary)
  assert.equal(titleStyle.flexShrink, '0')
  assert.notEqual(titleStyle.textOverflow, 'ellipsis')
  assert.equal(titleStyle.whiteSpace, 'nowrap')
  assert.equal(trailingStyle.flexShrink, '0')
  assert.equal(trailingStyle.whiteSpace, 'nowrap')
  assert.equal(summaryStyle.textOverflow, 'ellipsis')
  assert.notEqual(summaryStyle.flexShrink, '0')
  const buttons = [...row.querySelectorAll('button')]
  for (const a of buttons) for (const b of buttons) assert.ok(a === b || a.contains(b) === false)
}

test('TraceRow 结构回归：普通 bash 行完整显示工具名与耗时，仅摘要可省略，窄栏双层不隐藏耗时', async () => {
  const longCommand =
    'cd /root/code/helm && (ls -l /proc/[0-9]*/cwd 2>/dev/null | rg -c helm) && pnpm --filter @helmx/web build && echo done'
  await withHostStyles(
    rowUi(trace({
      toolName: 'bash',
      status: 'done',
      durationMs: 1500,
      input: { command: longCommand },
      resultText: 'ok',
    })),
    async ({ host, rerender }) => {
      assertRowStructure(host, { title: 'bash', elapsed: '1.5s', summary: longCommand })
      const body = host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
      const nameParts =
        (body.getAttribute('aria-labelledby') ?? '').split(' ').map((id) => document.getElementById(id)?.textContent ?? '')
      assert.deepEqual(nameParts, ['bash', longCommand, '1.5s'])
      await actClick(body)
      assert.equal(body.getAttribute('aria-expanded'), 'true')
      assert.equal(body.querySelector('.helmx-timeline-row-trailing')?.textContent, '1.5s')

      resetServerClock()
      await rerender(rowUi(trace({
        toolName: 'bash',
        status: 'running',
        startedAt: Date.now() - 120_000,
        input: { command: 'sleep 1' },
      })))
      assertRowStructure(host, { title: 'bash', elapsed: '2m00s', summary: 'sleep 1' })
    },
  )
})

test('TraceRow 结构回归：子代理会话内部工具行与普通行同契约（bash 完整、耗时完整、无嵌套按钮）', async () => {
  const subagentTool = trace({
    key: 'sub-bash',
    toolName: 'bash',
    status: 'done',
    durationMs: 2340,
    input: { command: 'rg -n "b..." packages/web/src && echo truncated-name-bug' },
    resultText: 'ok',
  })
  await withHostStyles(
    stepGroupUi(
      [{ kind: 'thinking', thinking: { key: 'sub-think', text: '子代理先检查截断根因' } }, { kind: 'tool', tool: subagentTool }],
      false,
    ),
    async ({ host }) => {
      await actClick(host.querySelector<HTMLButtonElement>(SUMMARY_BTN_SEL))
      const stepsHost = host.querySelector<HTMLElement>('.trace-group-steps')!
      const innerRow = [...stepsHost.querySelectorAll<HTMLElement>('.helmx-timeline-row')].find(
        (r) => r.querySelector('.helmx-timeline-row-title')?.textContent === 'bash',
      )!
      assert.ok(innerRow !== undefined)
      const wrapper = innerRow.parentElement!
      const traceHost = wrapper.parentElement!
      assertRowStructure(
        wrapper,
        { title: 'bash', elapsed: '2.3s', summary: 'rg -n "b..." packages/web/src && echo truncated-name-bug' },
      )
      assert.equal(getComputedStyle(wrapper).containerType, 'inline-size')
      assert.ok(innerRow.querySelector('.helmx-timeline-row-actions') === null)
      const innerBody = innerRow.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
      assert.equal(innerBody.getAttribute('aria-expanded'), 'false')
      assert.equal(innerBody.getAttribute('data-outline-card-id'), null)
      await actClick(innerBody)
      assert.ok(traceHost.querySelector('.trace-expanded-body') !== null)
      assert.equal(innerBody.querySelector('.helmx-timeline-row-trailing')?.textContent, '2.3s')
    },
  )
})

test('TraceRow 结构回归：replaceRow 插件行经宿主 disclosure 桥保留 IO 面板、outline 锚点与兄弟按钮，导航不吞折叠', async () => {
  seedPluginClientModule('demo:replace-row', 'index.tsx', {
    PluginToolRow: (props: Record<string, unknown>) =>
      e(TimelineRow, {
        title: String(props['toolName']),
        icon: 'bot',
        summary: 'worker prompt excerpt',
        status: e(StatusLight, { tone: 'done', label: 'Done' }),
        trailing: '3.21s',
        disclosure: props['disclosure'] as ToolViewProps['disclosure'],
        navigation: { label: 'Open child conversation #77', onClick: () => {} },
        actions: e(TimelineRowAction, null, e('button', { type: 'button', 'aria-label': 'Copy' }, 'copy')),
      }),
  })
  const replaceRowStore = makeTestStore({
    plugins: [makePlugin({ id: 'demo:replace-row', name: 'Demo ReplaceRow', clientHashes: { 'index.tsx': 'seeded' } })],
  })
  await withHostStyles(
    e(
      HostStoreProviders,
      { value: replaceRowStore },
      e(TraceRow, {
        tool: trace({
          key: 'sub-1',
          toolName: 'subagent',
          status: 'done',
          durationMs: 3210,
          input: { prompt: 'worker prompt excerpt' },
          toolView: {
            pluginId: 'demo:replace-row',
            spec: {
              id: 'demo-rr',
              toolNames: ['subagent'],
              replaceRow: true,
              foldable: true,
              client: { module: 'index.tsx', export: 'PluginToolRow' },
            },
          },
        }),
        conversationId: 7,
        defaultOpen: false,
      }),
    ),
    async ({ host }) => {
      const row = host.querySelector<HTMLElement>('.helmx-timeline-row')!
      assert.ok(row !== null && host.querySelectorAll('.helmx-timeline-row').length === 1)
      const disclosureBtn = row.querySelector<HTMLButtonElement>('button.helmx-timeline-row-disclosure')!
      const navBody = row.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
      assert.ok(disclosureBtn !== null && navBody !== null)
      assert.ok(disclosureBtn.compareDocumentPosition(navBody) & Node.DOCUMENT_POSITION_FOLLOWING)
      assert.ok(!disclosureBtn.contains(navBody) && !navBody.contains(disclosureBtn))
      assert.ok(disclosureBtn.querySelector('.helmx-timeline-row-leading .helmx-timeline-row-chevron') !== null)
      assert.ok(navBody.querySelector('.helmx-timeline-row-leading') === null)
      assert.equal(navBody.getAttribute('aria-expanded'), null)
      assert.equal(navBody.getAttribute('title'), 'Open child conversation #77')
      assert.ok(navBody.querySelector('.helmx-timeline-row-link.lucide-external-link') !== null)
      assert.equal(navBody.querySelector('.helmx-timeline-row-trailing')?.textContent, '3.21s')
      assert.equal(navBody.querySelector('.helmx-timeline-row-title')?.textContent, 'subagent')
      const actionBtn = row.querySelector<HTMLButtonElement>('.helmx-timeline-row-actions button')!
      assert.ok(actionBtn.closest('.helmx-timeline-row-action') !== null)
      assert.ok(row.querySelector('.helmx-timeline-row-actions .lucide-external-link') === null)
      assert.equal(getComputedStyle(actionBtn).height, '22px')
      assert.equal(getComputedStyle(actionBtn).width, '22px')

      const controls = disclosureBtn.getAttribute('aria-controls')!
      assert.ok(controls.length > 0)
      const panel = document.getElementById(controls)!
      assert.ok(panel !== null && panel.hasAttribute('hidden'))
      await actClick(navBody)
      assert.equal(disclosureBtn.getAttribute('aria-expanded'), 'false')
      await actClick(disclosureBtn)
      assert.equal(disclosureBtn.getAttribute('aria-expanded'), 'true')
      assert.equal(panel.hasAttribute('hidden'), false)
      assert.ok(host.querySelector('[data-outline-card-id]') === null)
    },
  )
})

test('TraceRow：tool.view 透传 presentationMeta 且不再透传 siblingCalls/structuredOutput（inline 与 replaceRow 行为不变）', async () => {
  const received: Array<Record<string, unknown>> = []
  seedPluginClientModule(
    'demo:toolview',
    'index.tsx',
    {
      ProbeToolView: (props: Record<string, unknown>) => {
        received.push(props)
        const meta = props.presentationMeta as { workerId?: number } | undefined
        return e('div', { className: 'probe-tool-view' }, `worker:${meta?.workerId ?? 'none'}`)
      },
    },
    'hash-tv-1',
  )
  const tvStore = makeTestStore({
    plugins: [makePlugin({ id: 'demo:toolview', name: 'Demo ToolView', clientHashes: { 'index.tsx': 'hash-tv-1' } })],
  })
  const meta = { workerId: 42 }
  const tvUi = (callId: string, resultText: string, spec: Record<string, unknown>) =>
    e(
      HostStoreProviders,
      { value: tvStore },
      e(TraceRow, {
        tool: trace({
          key: `tool:${callId}`,
          callId,
          toolName: 'dispatch_demo',
          resultText,
          presentationMeta: meta,
          toolView: { pluginId: 'demo:toolview', spec: spec as never },
        }),
        conversationId: 7,
        defaultOpen: false,
      }),
    )

  try {
    await withMountedRoot(
      tvUi(
        'c-tv-1',
        'ok',
        {
          id: 'demo-tv',
          toolNames: ['dispatch_demo'],
          replaceRow: true,
          client: { module: 'index.tsx', export: 'ProbeToolView' },
        },
      ),
      async ({ host, rerender }) => {
        await waitForCondition(() => host.querySelector('.probe-tool-view') !== null)
        assert.ok(host.querySelector('.helmx-timeline-row') === null)
        assert.equal(host.querySelector('.probe-tool-view')?.textContent, 'worker:42')
        const lastReplace = received.at(-1)!
        assert.equal(lastReplace.callId, 'c-tv-1')
        assert.equal(lastReplace.conversationId, 7)
        assert.equal(lastReplace.presentationMeta, meta)
        assert.equal('siblingCalls' in lastReplace, false)
        assert.equal('structuredOutput' in lastReplace, false)

        received.length = 0
        await rerender(
          tvUi(
            'c-tv-2',
            'inline-ok',
            {
              id: 'demo-tv-inline',
              toolNames: ['dispatch_demo'],
              client: { module: 'index.tsx', export: 'ProbeToolView' },
            },
          ),
        )
        await waitForCondition(() => host.querySelector('.trace-toolview .probe-tool-view') !== null)
        assert.ok(host.querySelector('.helmx-timeline-row') !== null)
        const lastInline = received.at(-1)!
        assert.equal(lastInline.presentationMeta, meta)
        assert.equal('siblingCalls' in lastInline, false)
        assert.equal('structuredOutput' in lastInline, false)
      },
    )
  } finally {
    resetPluginClientCache()
  }
})

test('ConversationTimeline 端到端装配：toolResult.details 透传至 ToolViewProps.presentationMeta，并通过 TimelineToolCallsContext 按 toolName 分片供给 useTimelineToolCalls（无关工具更新零通知）', async () => {
  resetPluginClientCache()
  const receivedProps = new Map<string, Record<string, unknown>>()
  const observedShards = new Map<string, ReadonlyArray<{
    callId: string; status: string; presentationMeta?: Readonly<Record<string,
    unknown>>,
  }>>()
  const shardRenders = new Map<string, number>()

  const SubagentShardObserver = React.memo(function SubagentShardObserver({ callId }: { callId: string }) {
    const subagentCalls = useTimelineToolCalls('subagent')
    observedShards.set(callId, subagentCalls)
    shardRenders.set(callId, (shardRenders.get(callId) ?? 0) + 1)
    const isLatest = subagentCalls.length === 0 || subagentCalls.at(-1)?.callId === callId
    return e('span', { className: 'subagent-shard-observer', 'data-call-id': callId, 'data-latest': String(isLatest) }, `slice:${subagentCalls.length}`)
  })

  function SubagentProbe(props: Record<string, unknown>) {
    const callId = String(props['callId'])
    receivedProps.set(callId, props)
    const meta =
      props['presentationMeta'] as { execution?: { conversationId?: number; executionId?: string } } | undefined
    const target =
      meta?.execution?.conversationId !== undefined
        ? `conv:${meta.execution.conversationId}`
        : meta?.execution?.executionId !== undefined
          ? `ext:${meta.execution.executionId}`
          : 'none'
    return e('div', { className: 'subagent-probe' }, `${callId}|${target}|`, e(SubagentShardObserver, { callId }))
  }
  seedPluginClientModule('demo:workflow-probe', 'index.tsx', { SubagentProbe }, 'h-tl-1')

  const baseConv = makeConversation(1, { title: '主会话', cwd: '/repo', model: 'faux/m1', createdAt: 1, updatedAt: 1 })
  const uiContributions = [
    {
      pluginId: 'demo:workflow-probe',
      surface: 'tool.view' as const,
      spec: {
        id: 'subagent-probe',
        toolNames: ['subagent'],
        replaceRow: true,
        client: { module: 'index.tsx', export: 'SubagentProbe' },
      },
    },
  ]
  const plugins = [makePlugin({
    id: 'demo:workflow-probe',
    name: 'Workflow Probe',
    clientHashes: { 'index.tsx': 'h-tl-1' },
  })]
  const metaNative = { ok: true, execution: { conversationId: 42 } }
  const metaExternal = { ok: true, execution: { executionId: 'pane-99' } }
  const initialEntries: ConversationEntry[] = [
    { id: '1', kind: 'helmx.input', data: { text: '执行子任务', origin: 'human' } },
    {
      id: '2',
      kind: 'pi.assistant',
      model: [
        {
          role: 'assistant',
          content: [
            { type: 'toolCall', id: 'sub_1', name: 'subagent', arguments: { prompt: '首轮' } },
            {
              type: 'toolCall',
              id: 'ext_1',
              name: 'subagent',
              arguments: { prompt: '外部首轮', agentType: 'herdr:codex' },
            },
          ],
        },
      ],
    },
    {
      id: '3',
      kind: 'pi.tool-result',
      model: [{
        role: 'toolResult',
        toolCallId: 'sub_1',
        toolName: 'subagent',
        content: [{ type: 'text', text: '首轮完成' }],
        details: metaNative,
        isError: false,
      }],
    },
    {
      id: '4',
      kind: 'pi.tool-result',
      model: [{
        role: 'toolResult',
        toolCallId: 'ext_1',
        toolName: 'subagent',
        content: [{ type: 'text', text: '外部首轮完成' }],
        details: metaExternal,
        isError: false,
      }],
    },
  ]
  const noopEdit = () => {}
  const tlUi = (entries: ConversationEntry[], live?: ConversationLive) =>
    e(
      HostStoreProviders,
      {
        value: makeTestStore({
          conversations: [baseConv],
          conversationDetails: { 1: { ...baseConv, entries } },
          conversationLives: live !== undefined ? { 1: live } : {},
          plugins,
          uiContributions,
        }),
      },
      e(ConversationTimeline, {
        conversation: live !== undefined ? { ...baseConv, status: 'working' } : baseConv,
        detailEntries: entries,
        ...(live !== undefined ? { live } : {}),
        onRequestEdit: noopEdit,
      }),
    )

  try {
    await withMountedRoot(tlUi(initialEntries), async ({ host, rerender }) => {
      await waitForCondition(() => host.querySelectorAll('.subagent-probe').length === 2)
      const propsSub1 = receivedProps.get('sub_1')!
      const propsExt1 = receivedProps.get('ext_1')!
      assert.deepEqual(propsSub1['presentationMeta'], metaNative)
      assert.deepEqual(propsExt1['presentationMeta'], metaExternal)
      assert.equal('structuredOutput' in propsSub1, false)
      assert.equal('siblingCalls' in propsSub1, false)

      const initialShard = observedShards.get('sub_1')!
      assert.deepEqual(initialShard.map((c) => c.callId), ['sub_1', 'ext_1'])
      assert.deepEqual(initialShard[0]?.presentationMeta, metaNative)
      assert.deepEqual(initialShard[1]?.presentationMeta, metaExternal)
      assert.equal(observedShards.get('ext_1'), initialShard)
      const rendersBeforeBash = shardRenders.get('sub_1')!

      const entriesWithBash: ConversationEntry[] = [
        ...initialEntries,
        {
          id: '5',
          kind: 'pi.assistant',
          model: [{
            role: 'assistant',
            content: [{ type: 'toolCall', id: 'bash_1', name: 'bash', arguments: { command: 'ls' } }],
          }],
        },
        {
          id: '6',
          kind: 'pi.tool-result',
          model: [{
            role: 'toolResult',
            toolCallId: 'bash_1',
            toolName: 'bash',
            content: [{ type: 'text', text: 'ok' }],
            details: { exitCode: 0 },
            isError: false,
          }],
        },
      ]
      const liveWithRead: ConversationLive = {
        conversationId: 1,
        updatedAt: 200,
        text: '正在继续处理…',
        tools: [{ callId: 'read_live', toolName: 'read', status: 'running', input: { path: 'a.ts' } }],
      }
      await rerender(tlUi(entriesWithBash, liveWithRead))
      await waitForCondition(() => host.textContent?.includes('正在继续处理…') === true)
      assert.equal(observedShards.get('sub_1'), initialShard)
      assert.equal(shardRenders.get('sub_1'), rendersBeforeBash)

      const entriesWithResume: ConversationEntry[] = [
        ...entriesWithBash,
        {
          id: '7',
          kind: 'pi.assistant',
          model: [{
            role: 'assistant',
            content: [{ type: 'toolCall', id: 'sub_2', name: 'subagent', arguments: { resume: 42, prompt: '续接' } }],
          }],
        },
      ]
      await rerender(tlUi(entriesWithResume))
      await waitForCondition(() => host.querySelectorAll('.subagent-probe').length === 3)
      const updatedShard = observedShards.get('sub_1')!
      assert.notEqual(updatedShard, initialShard)
      assert.deepEqual(updatedShard.map((c) => c.callId), ['sub_1', 'ext_1', 'sub_2'])
      assert.equal(updatedShard[0], initialShard[0])
      assert.equal(host.querySelector('[data-call-id="sub_1"]')?.getAttribute('data-latest'), 'false')
      assert.equal(host.querySelector('[data-call-id="sub_2"]')?.getAttribute('data-latest'), 'true')
    })
  } finally {
    resetPluginClientCache()
  }
})

test('TraceRow：replaceRow=true 经 props.disclosure 把宿主 IO 面板接入公共行，保留插件跳转并展示完整入参/输出/截断与原始数据', async () => {
  resetPluginClientCache()
  let cardClicks = 0
  seedPluginClientModule(
    'demo:cards',
    'index.tsx',
    {
      CardRow: (props: Record<string, unknown>) =>
        e(
          'div',
          { className: 'demo-card-row' },
          e('button', { type: 'button', className: 'demo-card-nav', onClick: () => { cardClicks += 1 } }, `card:${String(props['toolName'])}`),
          props['disclosure'] !== undefined
            ? e(
                'button',
                {
                  type: 'button',
                  className: 'demo-card-disclosure',
                  'aria-expanded': String((props['disclosure'] as { open: boolean }).open),
                  'aria-controls': String((props['disclosure'] as { controls: string }).controls),
                  onClick: (props['disclosure'] as { onToggle: () => void }).onToggle,
                },
                'io',
              )
            : null,
        ),
    },
    'hash-io-1',
  )
  const makeCardStore = (locale: 'en' | 'zh-CN' = 'en') =>
    makeTestStore({
      locale,
      plugins: [makePlugin({ id: 'demo:cards', name: 'Demo Cards', clientHashes: { 'index.tsx': 'hash-io-1' } })],
    })

  try {
    await withMountedRoot(
      e(
        HostStoreProviders,
        { value: makeCardStore('en') },
        e(TraceRow, {
          tool: trace({
            key: 'tool:sw-1',
            callId: 'sw-1',
            toolName: 'swarm_dispatch_worker',
            input: { name: 'author', prompt: 'Line 1: audit auth\nLine 2: run tests' },
            resultText: 'Dispatched @author (#51), brief=#1.',
            resultTruncation: { truncated: true, totalLines: 120 },
            resultEntryId: '99',
            presentationMeta: { workerConversationId: 51, seq: 1 },
            artifactRef: 'art_sw_1',
            toolView: {
              pluginId: 'demo:cards',
              spec: {
                id: 'swarm-card',
                toolNames: ['swarm_dispatch_worker'],
                replaceRow: true,
                client: { module: 'index.tsx', export: 'CardRow' },
              },
            },
          }),
          conversationId: 7,
          defaultOpen: false,
        }),
      ),
      async ({ host, rerender }) => {
        await waitForCondition(() => host.querySelector('.demo-card-row') !== null)
        assert.ok(host.querySelector('.trace-block') === null)
        assert.ok(host.querySelector('.helmx-timeline-row') === null)

        const toggle = host.querySelector<HTMLButtonElement>('.demo-card-disclosure')!
        assert.equal(toggle.getAttribute('aria-expanded'), 'false')
        const panel = document.getElementById(toggle.getAttribute('aria-controls')!)!
        assert.ok(panel !== null && panel.hidden === true)

        await actClick(host.querySelector<HTMLButtonElement>('.demo-card-nav'))
        assert.equal(cardClicks, 1)
        assert.equal(toggle.getAttribute('aria-expanded'), 'false')

        await actClick(toggle)
        assert.equal(toggle.getAttribute('aria-expanded'), 'true')
        assert.equal(panel.hidden, false)
        assert.ok(panel.querySelector('.trace-kv') !== null)
        assert.match(panel.textContent ?? '', /Line 1: audit auth\nLine 2: run tests/)
        assert.match(panel.textContent ?? '', /Dispatched @author \(#51\), brief=#1\./)
        assert.match(panel.textContent ?? '', /Load more preview/)
        assert.doesNotMatch(panel.textContent ?? '', /#art_sw_1/)
        const artifactBtn = buttonByText(panel, /^Open full artifact$/)
        assert.equal(artifactBtn.title, 'art_sw_1')
        assert.equal(artifactBtn.classList.contains('btn-inline'), true)
        assert.equal(buttonByText(panel, 'Copy output').disabled, true)

        await actClick(panel.querySelector<HTMLButtonElement>('.trace-raw .btn-inline'))
        assert.match(panel.textContent ?? '', /"workerConversationId": 51/)

        await actClick(toggle)
        assert.equal(toggle.getAttribute('aria-expanded'), 'false')
        assert.equal(panel.hidden, true)

        await rerender(
          e(
            HostStoreProviders,
            { value: makeCardStore('zh-CN') },
            e(TraceRow, {
              tool: trace({
                key: 'tool:bash-override',
                callId: 'b-1',
                toolName: 'bash',
                status: 'running',
                input: { command: 'echo hi' },
                toolView: {
                  pluginId: 'demo:cards',
                  spec: {
                    id: 'bash-card',
                    toolNames: ['bash'],
                    replaceRow: true,
                    client: { module: 'index.tsx', export: 'CardRow' },
                  },
                },
              }),
              conversationId: 7,
              defaultOpen: true,
            }),
          ),
        )
        const zhToggle = host.querySelector<HTMLButtonElement>('.demo-card-disclosure')!
        if (zhToggle.getAttribute('aria-expanded') === 'false') await actClick(zhToggle)
        assert.ok(host.querySelector('.trace-cmd-head') === null)
        assert.ok(host.querySelector('.trace-kv') !== null)
        assert.match(host.textContent ?? '', /执行中，暂无输出。/)
      },
    )
  } finally {
    resetPluginClientCache()
  }
})

test('StepGroup：连续同名工具自动折叠为 RepeatedToolRunRow（成功与失败均默认收敛、点击逐层展开，且保留手动收起覆盖）', async () => {
  const steps: FoldableStep[] = [
    { kind: 'thinking', thinking: { key: 'th-rep', text: '读取相关源码' } },
    { kind: 'tool', tool: trace({ key: 'r1', toolName: 'read', durationMs: 40, input: { path: 'src/a.ts' }, resultText: 'a' }) },
    { kind: 'tool', tool: trace({ key: 'r2', toolName: 'read', durationMs: 50, input: { path: 'src/b.ts' }, resultText: 'b' }) },
    { kind: 'tool', tool: trace({ key: 'r3', toolName: 'read', durationMs: 60, input: { path: 'src/c.ts' }, resultText: 'c' }) },
    { kind: 'tool', tool: trace({ key: 'b1', toolName: 'bash', status: 'done', durationMs: 100, input: { command: 'pnpm test' } }) },
  ]
  await withMountedRoot(stepGroupUi(steps, false), async ({ host }) => {
    // 1. 成功态默认收敛
    const rootBtn = host.querySelector<HTMLButtonElement>(SUMMARY_BTN_SEL)!
    assert.equal(rootBtn.getAttribute('aria-expanded'), 'false')
    assert.match(rootBtn.textContent ?? '', /read ×3 · bash/)

    // 2. 展开 StepGroup 后，3 个连续 read 折叠成一条 ×3 的 RepeatedToolRunRow 且默认收敛
    await actClick(rootBtn)
    const repeatRow = host.querySelector<HTMLElement>('.trace-repeat-run')!
    assert.ok(repeatRow !== null)
    const repeatBtn = repeatRow.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
    assert.equal(repeatBtn.getAttribute('aria-expanded'), 'false')
    assert.match(repeatBtn.textContent ?? '', /read/)
    assert.equal(repeatBtn.querySelector('.helmx-timeline-row-badges .trace-repeat-count')?.textContent, '×3')
    assert.ok(repeatBtn.querySelector('.helmx-timeline-row-badges .badge') === null)
    assert.match(repeatBtn.textContent ?? '', /src\/a\.ts, src\/b\.ts, src\/c\.ts/)
    assert.equal(repeatBtn.querySelector('.helmx-timeline-row-trailing')?.textContent, '150ms')

    // 3. 点击 RepeatedToolRunRow 展开全部 3 条 read 明细
    await actClick(repeatBtn)
    assert.equal(repeatBtn.getAttribute('aria-expanded'), 'true')
    assert.equal(repeatRow.querySelectorAll('.trace-group-steps .helmx-timeline-row').length, 3)
  })

  // 4. 若连续组内出现失败项，StepGroup 与 RepeatedToolRunRow 及失败子项均保持默认收敛并显式标失败，点击逐层揭示详情
  const failingSteps: FoldableStep[] = [
    { kind: 'thinking', thinking: { key: 'th-f', text: '重试命令' } },
    { kind: 'tool', tool: trace({ key: 'b-ok', toolName: 'bash', durationMs: 50, input: { command: 'echo 1' } }) },
    { kind: 'tool', tool: trace({ key: 'b-err', toolName: 'bash', status: 'error', isError: true, durationMs: 80, input: { command: 'pnpm verify' }, resultText: 'failed line' }) },
  ]
  await withMountedRoot(stepGroupUi(failingSteps, false), async ({ host }) => {
    const rootBtn = host.querySelector<HTMLButtonElement>(SUMMARY_BTN_SEL)!
    assert.equal(rootBtn.getAttribute('aria-expanded'), 'false')
    assert.equal(rootBtn.querySelector('.helmx-timeline-row-status .badge')?.textContent, '1 failed')
    assert.doesNotMatch(host.textContent ?? '', /failed line/)

    await actClick(rootBtn)
    const failRepeat = host.querySelector<HTMLElement>('.trace-repeat-run')!
    const failRepeatBtn = failRepeat.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
    assert.equal(failRepeatBtn.getAttribute('aria-expanded'), 'false')
    assert.equal(failRepeatBtn.querySelector('.helmx-timeline-row-status .badge')?.textContent, '1 failed')
    assert.doesNotMatch(failRepeat.textContent ?? '', /failed line/)

    await actClick(failRepeatBtn)
    assert.equal(failRepeatBtn.getAttribute('aria-expanded'), 'true')
    const failedChildBtn = failRepeat.querySelector<HTMLButtonElement>(
      '.trace-group-steps .helmx-timeline-row[data-error] button.helmx-timeline-row-body',
    )!
    assert.equal(failedChildBtn.getAttribute('aria-expanded'), 'false')
    assert.equal(failedChildBtn.querySelector('.helmx-timeline-row-status .badge')?.textContent, 'Failed')
    assert.doesNotMatch(failRepeat.textContent ?? '', /failed line/)

    await actClick(failedChildBtn)
    assert.equal(failedChildBtn.getAttribute('aria-expanded'), 'true')
    assert.match(failRepeat.textContent ?? '', /failed line/)
  })

  // 5. 运行中无错误时，MultiStepGroup 与 RepeatedToolRunRow 均不渲染进行中 / done/total 状态胶囊；手动收起后后续成员报错仍保留手动收起覆盖
  const runningRepeatSteps: FoldableStep[] = [
    { kind: 'thinking', thinking: { key: 'th-r', text: '连续运行' } },
    { kind: 'tool', tool: trace({ key: 'b-1', toolName: 'bash', status: 'done', durationMs: 20, input: { command: 'cmd 1' } }) },
    { kind: 'tool', tool: trace({ key: 'b-2', toolName: 'bash', status: 'running', input: { command: 'cmd 2' } }) },
  ]
  await withMountedRoot(stepGroupUi(runningRepeatSteps, true), async ({ host, rerender }) => {
    const rootBtn = host.querySelector<HTMLButtonElement>(SUMMARY_BTN_SEL)!
    assert.equal(rootBtn.getAttribute('aria-expanded'), 'true')
    assert.ok(rootBtn.querySelector('.helmx-timeline-row-status .badge') === null)
    assert.doesNotMatch(rootBtn.textContent ?? '', /1\/2|running|进行中/)

    const repeatBtn = host.querySelector<HTMLButtonElement>('.trace-repeat-run button.helmx-timeline-row-body')!
    assert.equal(repeatBtn.getAttribute('aria-expanded'), 'true')
    assert.ok(repeatBtn.querySelector('.helmx-timeline-row-status .badge') === null)
    assert.doesNotMatch(repeatBtn.textContent ?? '', /1\/2/)

    await actClick(repeatBtn)
    assert.equal(repeatBtn.getAttribute('aria-expanded'), 'false')
    assert.ok(repeatBtn.querySelector('.helmx-timeline-row-status .badge') === null)
    assert.doesNotMatch(repeatBtn.textContent ?? '', /1\/2/)

    await rerender(
      stepGroupUi(
        [
          { kind: 'thinking', thinking: { key: 'th-r', text: '连续运行' } },
          { kind: 'tool', tool: trace({ key: 'b-1', toolName: 'bash', status: 'error', isError: true, durationMs: 30, input: { command: 'cmd 1' }, resultText: 'boom' }) },
          { kind: 'tool', tool: trace({ key: 'b-2', toolName: 'bash', status: 'running', input: { command: 'cmd 2' } }) },
        ],
        true,
      ),
    )
    const updatedRepeatBtn = host.querySelector<HTMLButtonElement>('.trace-repeat-run button.helmx-timeline-row-body')!
    assert.equal(updatedRepeatBtn.getAttribute('aria-expanded'), 'false')
    assert.equal(updatedRepeatBtn.querySelector('.helmx-timeline-row-status .badge')?.textContent, '1 failed')
  })

  // 6. 多工具运行中（含已完成与进行中、无思考、无错误）：MultiStepGroup 在展开与手动收起态均不渲染 done/total、进行中状态胶囊或并行徽标
  const t0 = 1_700_000_000_000
  const parallelRunningSteps: FoldableStep[] = [
    { kind: 'tool', tool: trace({ key: 'p-1', toolName: 'read', status: 'done', startedAt: t0, durationMs: 40, endedAt: t0 + 40, input: { path: 'a.ts' } }) },
    { kind: 'tool', tool: trace({ key: 'p-2', toolName: 'read', status: 'running', startedAt: t0, input: { path: 'b.ts' } }) },
    { kind: 'tool', tool: trace({ key: 'p-3', toolName: 'bash', status: 'running', startedAt: t0, input: { command: 'ls' } }) },
  ]
  await withMountedRoot(stepGroupUi(parallelRunningSteps, true), async ({ host }) => {
    const rootBtn = host.querySelector<HTMLButtonElement>(SUMMARY_BTN_SEL)!
    assert.equal(rootBtn.getAttribute('aria-expanded'), 'true')
    assert.doesNotMatch(rootBtn.textContent ?? '', /Parallel|并行/)
    assert.ok(rootBtn.querySelector('.helmx-timeline-row-status .badge') === null)
    assert.doesNotMatch(rootBtn.textContent ?? '', /1\/3|running|进行中/)

    await actClick(rootBtn)
    assert.equal(rootBtn.getAttribute('aria-expanded'), 'false')
    assert.ok(rootBtn.querySelector('.helmx-timeline-row-status .badge') === null)
    assert.doesNotMatch(rootBtn.textContent ?? '', /1\/3|running|进行中/)
  })
})

test('AssistantTurnView：并行子任务批处理自动展开/成功收敛/大纲定位展开，且 TurnTouchedFilesBar 联动变更查看与上下文', async () => {
  resetPluginClientCache()
  seedPluginClientModule('demo:subtasks', 'index.tsx', {
    SubRow: (props: Record<string, unknown>) =>
      e(TimelineRow, {
        title: String((props['input'] as { name?: string } | undefined)?.name ?? props['toolName']),
        icon: 'bot',
        summary: String(props['status']),
        disclosure: props['disclosure'] as ToolViewProps['disclosure'],
        statusLight: e(StatusLight, {
          status: props['status'] === 'running' ? 'working' : props['status'] === 'error' ? 'failed' : 'done',
          label: String(props['status']),
        }),
      }),
  })
  const workbenchCalls: Array<{ tab?: string; conversationId?: number; params?: Record<string, unknown> }> = []
  const subStore = makeTestStore({
    locale: 'en',
    plugins: [
      makePlugin({ id: 'demo:subtasks', name: 'Subtasks', clientHashes: { 'index.tsx': 'h1' } }),
      makePlugin({
        id: 'builtin:changes',
        name: 'Changes',
        actions: ['inspect_workspace', 'inspect_workspace_file'],
      }),
    ],
    uiContributions: [
      {
        pluginId: 'builtin:changes',
        surface: 'workbench.panel',
        spec: {
          id: 'changes',
          label: { en: 'Changes', 'zh-CN': '变更' },
          icon: 'file-diff',
          layout: 'full-bleed',
          preferredWidth: 'wide',
          purpose: 'workspace-changes',
          client: { module: 'index.tsx', export: 'X' },
        },
      },
    ],
  })
  ;(subStore.actions as unknown as { openRightWorkbench: (opts?: { tab?: string; conversationId?: number; params?: Record<string, unknown> }) => void }).openRightWorkbench =
    (opts) => {
      if (opts) workbenchCalls.push(opts)
    }

  const subView = {
    pluginId: 'demo:subtasks',
    spec: { id: 'sub-card', toolNames: ['subagent'], replaceRow: true, client: { module: 'index.tsx', export: 'SubRow' } },
  }
  const conv = makeConversation({ id: 9, status: 'idle', cwd: '/repo' })
  const t0 = 1_700_000_000_000

  const makeSubTurn = (running: boolean): Parameters<typeof AssistantTurnView>[0]['turn'] => ({
    kind: 'assistant',
    key: 'turn:9',
    entryIds: ['901', '902'],
    live: running,
    segments: [
      {
        kind: 'tool',
        key: 'tool:sub1',
        tool: trace({
          key: 'tool:sub1',
          callId: 'sub1',
          toolName: 'subagent',
          status: running ? 'running' : 'done',
          startedAt: t0,
          ...(running ? {} : { durationMs: 2000, endedAt: t0 + 2000 }),
          input: { name: 'Worker Alpha' },
          toolView: subView,
        }),
      },
      {
        kind: 'tool',
        key: 'tool:sub2',
        tool: trace({
          key: 'tool:sub2',
          callId: 'sub2',
          toolName: 'subagent',
          status: running ? 'running' : 'done',
          startedAt: t0,
          ...(running ? {} : { durationMs: 2500, endedAt: t0 + 2500 }),
          input: { name: 'Worker Beta' },
          toolView: subView,
        }),
      },
      {
        kind: 'step-group',
        key: 'group:2',
        stepCount: 1,
        steps: [
          {
            kind: 'tool',
            tool: trace({
              key: 'tool:edit1',
              toolName: 'edit',
              status: 'done',
              input: { path: '/repo/src/app.ts' },
              presentationMeta: validEditMeta([{ kind: 'add', newLine: 1, text: 'new line' }]),
            }),
          },
        ],
      },
      { kind: 'text', key: 'text:3', text: 'All subtasks finished.' },
    ],
  })

  try {
    await withMountedRoot(
      e(
        HostStoreProviders,
        { value: subStore },
        e(AssistantTurnView, { turn: makeSubTurn(true), conversation: conv, onForkFromHere: async () => {} }),
      ),
      async ({ host, rerender }) => {
        // 1. 运行中：子任务批处理自动展开，不渲染 Parallel 徽标与 0/2 进行中胶囊
        const batch = host.querySelector<HTMLElement>('.trace-subtask-batch')!
        assert.ok(batch !== null)
        const batchBtn = batch.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
        assert.equal(batchBtn.getAttribute('aria-expanded'), 'true')
        assert.match(batchBtn.textContent ?? '', /Subtasks \(2\)/)
        assert.doesNotMatch(batchBtn.textContent ?? '', /Parallel|并行/)
        assert.ok(batchBtn.querySelector('.helmx-timeline-row-status .badge') === null)
        assert.doesNotMatch(batchBtn.textContent ?? '', /0\/2/)

        // 2. 全部完成后：自动收敛为 2/2 与墙钟耗时 2.5s
        await rerender(
          e(
            HostStoreProviders,
            { value: subStore },
            e(AssistantTurnView, { turn: makeSubTurn(false), conversation: conv, onForkFromHere: async () => {} }),
          ),
        )
        const settledBatchBtn = host.querySelector<HTMLButtonElement>('.trace-subtask-batch button.helmx-timeline-row-body')!
        assert.equal(settledBatchBtn.getAttribute('aria-expanded'), 'false')
        assert.match(settledBatchBtn.textContent ?? '', /2\/2/)
        assert.equal(settledBatchBtn.querySelector('.helmx-timeline-row-trailing')?.textContent, '2.5s')

        // 3. 派发 helmx:reveal-outline-card 时自动展开收敛批次以配合大纲定位
        await act(async () => {
          host.querySelector('.trace-subtask-batch')!.dispatchEvent(
            new CustomEvent('helmx:reveal-outline-card', { detail: { cardId: 'tool:sub2' }, bubbles: true }),
          )
        })
        assert.equal(settledBatchBtn.getAttribute('aria-expanded'), 'true')

        // 4. TurnTouchedFilesBar 展示变更文件总览与「View changes」并回传准确 turnEntryId
        const touchedHead = host.querySelector('.turn-touched-files-head')!
        assert.match(touchedHead.textContent ?? '', /Modified files \(1\)/)
        assert.match(touchedHead.textContent ?? '', /\+1/)
        const viewChangesBtn = buttonByText(host, /^View changes$/)
        await actClick(viewChangesBtn)
        assert.deepEqual(workbenchCalls[0], {
          tab: 'plugin:builtin:changes/changes',
          conversationId: 9,
          params: { scope: 'turn', turnEntryId: '901' },
        })
      },
    )

    // 5. 未启用 builtin:changes 或仅有无能力声明的同名 decoy changes 面板时均不显示「查看变更」（防误路由）
    const decoyChangesStore = makeTestStore({
      locale: 'en',
      plugins: [makePlugin({ id: 'thirdparty:decoy', name: 'Fake Changes', actions: [] })],
      uiContributions: [
        {
          pluginId: 'thirdparty:decoy',
          surface: 'workbench.panel',
          spec: { id: 'changes', label: { en: 'Changes', 'zh-CN': '变更' }, client: { module: 'index.tsx', export: 'Fake' } },
        },
      ],
    })
    await withMountedRoot(
      e(
        HostStoreProviders,
        { value: decoyChangesStore },
        e(AssistantTurnView, { turn: makeSubTurn(false), conversation: conv, onForkFromHere: async () => {} }),
      ),
      async ({ host }) => {
        assert.equal([...host.querySelectorAll('button')].some((b) => b.textContent?.includes('View changes')), false)
      },
    )
  } finally {
    resetPluginClientCache()
  }
})

test('BashToolBody：展示退出码徽标、超时徽标与真实 cwd 元信息', async () => {
  await withMountedRoot(
    bodyUi(
      trace({
        toolName: 'bash',
        status: 'error',
        isError: true,
        input: { command: 'sleep 10' },
        resultText: 'timed out output',
        presentationMeta: { ok: false, exitCode: 124, timedOut: true, cwd: '/repo/app' },
      }),
    ),
    async ({ host }) => {
      assert.match(host.querySelector('.trace-tool-meta-row')?.textContent ?? '', /Exit code 124\(non-zero\)/)
      assert.match(host.querySelector('.trace-tool-meta-row')?.textContent ?? '', /Timed out/)
      assert.match(host.querySelector('.trace-tool-meta-row')?.textContent ?? '', /Directory: \/repo\/app/)
      assert.ok(host.querySelector('.trace-error-pre') !== null)
    },
  )
})

test('TurnTouchedFilesContext：缺省返回空数组，Provider 内可读当前回合变更文件', async () => {
  function Probe() {
    const files = useTurnTouchedFiles()
    return e('span', { 'data-probe': files.map((f) => f.path).join(',') })
  }
  await withMountedRoot(e(Probe), async ({ host }) => {
    assert.equal(host.querySelector('[data-probe]')?.getAttribute('data-probe'), '')
  })
})

test('回归：非派发 toolView 卡不折叠进子任务批、0ms 同起顺序调用不误标并行、失败批次不挂绿色 ok、原始数据默认折叠且敏感入参脱敏', async () => {
  resetPluginClientCache()
  seedPluginClientModule('demo:cards', 'index.tsx', {
    CardRow: (props: Record<string, unknown>) =>
      e(TimelineRow, {
        title: String(props['toolName']),
        icon: 'bot',
        summary: String(props['status']),
        disclosure: props['disclosure'] as ToolViewProps['disclosure'],
        statusLight: e(StatusLight, {
          status: props['status'] === 'error' ? 'failed' : 'done',
          label: String(props['status']),
        }),
      }),
  })
  const cardStore = makeTestStore({
    locale: 'en',
    plugins: [makePlugin({ id: 'demo:cards', name: 'Cards', clientHashes: { 'index.tsx': 'h1' } })],
  })
  const makeCardView = (toolNames: string[]) => ({
    pluginId: 'demo:cards',
    spec: { id: `card-${toolNames[0]}`, toolNames, replaceRow: true, client: { module: 'index.tsx', export: 'CardRow' } },
  })
  const conv = makeConversation({ id: 22, status: 'idle', cwd: '/repo' })
  const t0 = 1_700_000_000_000

  const turn: Parameters<typeof AssistantTurnView>[0]['turn'] = {
    kind: 'assistant',
    key: 'turn:22',
    entryIds: ['2201'],
    live: false,
    segments: [
      // 非派发工具（update_steps / plan_propose / swarm_board_read / swarm_board_post）必须保持独立
      { kind: 'tool', key: 'tool:steps', tool: trace({ key: 'tool:steps', toolName: 'update_steps', toolView: makeCardView(['update_steps']) }) },
      { kind: 'tool', key: 'tool:plan', tool: trace({ key: 'tool:plan', toolName: 'plan_propose', toolView: makeCardView(['plan_propose']) }) },
      { kind: 'tool', key: 'tool:bread', tool: trace({ key: 'tool:bread', toolName: 'swarm_board_read', toolView: makeCardView(['swarm_board_read']) }) },
      { kind: 'tool', key: 'tool:bpost', tool: trace({ key: 'tool:bpost', toolName: 'swarm_board_post', toolView: makeCardView(['swarm_board_post']) }) },
      // 同消息顺序子任务（无 durationMs / 0ms + 1 失败 1 成功）：不误标并行，展开态计数不为 badge-ok
      {
        kind: 'tool',
        key: 'tool:sub1',
        tool: trace({
          key: 'tool:sub1',
          toolName: 'subagent',
          status: 'done',
          startedAt: t0,
          durationMs: 0,
          endedAt: t0,
          input: { name: 'Alpha' },
          toolView: makeCardView(['subagent']),
        }),
      },
      {
        kind: 'tool',
        key: 'tool:sub2',
        tool: trace({
          key: 'tool:sub2',
          toolName: 'subagent',
          status: 'error',
          isError: true,
          startedAt: t0,
          input: { name: 'Beta' },
          toolView: makeCardView(['subagent']),
        }),
      },
      // 失败通用工具：折叠摘要隐藏敏感键，KV 脱敏，且 Raw data 保持默认收起由用户主动展开
      {
        kind: 'step-group',
        key: 'group:g1',
        stepCount: 1,
        steps: [
          {
            kind: 'tool',
            tool: trace({
              key: 'tool:gen-err',
              toolName: 'webhook_call',
              status: 'error',
              isError: true,
              input: { token: 'super-secret-token', apiKey: 'sk-abc', endpoint: '/hooks/build' },
              resultText: undefined,
            }),
          },
        ],
      },
    ],
  }

  try {
    await withMountedRoot(
      e(
        HostStoreProviders,
        { value: cardStore },
        e(AssistantTurnView, { turn, conversation: conv, onForkFromHere: async () => {} }),
      ),
      async ({ host }) => {
        // 1. 仅真实 subagent 形成 1 个批处理组，步骤/计划/看板卡不进批
        const batches = host.querySelectorAll('.trace-subtask-batch')
        assert.equal(batches.length, 1)
        const batchHeader = batches[0]!.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
        assert.equal(batchHeader.getAttribute('aria-expanded'), 'true')
        assert.match(batchHeader.textContent ?? '', /Subtasks \(2\)/)
        assert.doesNotMatch(batchHeader.textContent ?? '', /Parallel/)
        // 展开含错误态计数徽标不得是绿色 ok
        assert.ok(batchHeader.querySelector('.badge-ok') === null)
        assert.equal(batchHeader.querySelector('.badge-err')?.textContent, '1/2')

        // 2. 敏感参数不得上浮进外层摘要，失败 StepGroup 默认收敛，手动展开后 Raw data 仍默认收起
        assert.doesNotMatch(host.textContent ?? '', /super-secret-token/)
        assert.doesNotMatch(host.textContent ?? '', /sk-abc/)
        assert.match(host.textContent ?? '', /endpoint=\/hooks\/build/)
        const errGroupBtn = host.querySelector<HTMLButtonElement>(
          '.trace-group:not(.trace-subtask-batch) > .helmx-timeline-row-container .helmx-timeline-row button.helmx-timeline-row-body',
        )!
        assert.equal(errGroupBtn.getAttribute('aria-expanded'), 'false')
        assert.equal(errGroupBtn.querySelector('.helmx-timeline-row-status .badge')?.textContent, '1 failed')

        await actClick(errGroupBtn)
        const errChildBtn = host.querySelector<HTMLButtonElement>(
          '.trace-group-steps .helmx-timeline-row[data-error] button.helmx-timeline-row-body',
        )!
        assert.equal(errChildBtn.getAttribute('aria-expanded'), 'false')
        assert.equal(errChildBtn.querySelector('.helmx-timeline-row-status .badge')?.textContent, 'Failed')

        await actClick(errChildBtn)
        const rawToggles = [...host.querySelectorAll<HTMLButtonElement>('button.btn-inline')].filter(
          (b) => b.textContent?.includes('Raw data'),
        )
        assert.ok(rawToggles.length >= 1)
        for (const toggle of rawToggles) {
          assert.equal(toggle.getAttribute('aria-expanded'), 'false')
        }
        assert.doesNotMatch(host.textContent ?? '', /super-secret-token/)
        assert.doesNotMatch(host.textContent ?? '', /sk-abc/)
      },
    )

    assert.deepEqual(
      inputKvEntries({ token: 'secret-tok', password: 'pw', maxTokens: 500, endpoint: '/ok' }),
      [
        { key: 'token', value: '[REDACTED]', block: false },
        { key: 'password', value: '[REDACTED]', block: false },
        { key: 'maxTokens', value: '500', block: false },
        { key: 'endpoint', value: '/ok', block: false },
      ],
    )
  } finally {
    resetPluginClientCache()
  }
})
