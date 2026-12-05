/**
 * 宿主内置工具展开体交互测试（happy-dom）：
 * 1. edit：running 待执行片段（无文件行号）→ done 已应用差异（真实行号），
 *    failure 错误 + 请求片段（不判定磁盘副作用），非法/缺失元数据显式
 *    诊断并默认展开原始数据；词级加深；服务端截断提示与折叠展开；大输入
 *    超预算提示并保留原始参数入口；
 * 2. write：源码预览前 12 行 / 共 N 行 / 展开全部 / 复制完整源码；
 * 3. read：spill 不做源码高亮且保留产物入口；普通结果按路径语言高亮；
 * 4. bash：命令复制头、输出默认尾 8 行、已折叠前 N 行与展开全部、退出码；
 * 5. 通用工具：键值展示 + 原始数据展开保留完整 JSON 入参与原始输出；
 * 6. TraceRow：无插件接管可点击展开内置体；tool.view inline 保留原始数据
 *    入口，插件视图不被内置体替换；单行统计 +N −N / N 行；运行中行
 *    右侧仅实时耗时秒表（startedAt 锚点，无锚点留空不编造）；摘要完整渲染
 *    命令首行、不按字符数截断（宽度裁剪交给 CSS 省略）；折叠 chevron 统一在
 *    左侧首位（右侧只放耗时/徽标），replaceRow 卡的 IO 开关同为行首 chevron 形态；
 * 7. 时间线小卡片结构回归（四区 Leading / Content / Result / Actions）：完整工具名、
 *    完整耗时、仅摘要可省略、窄栏双层不隐藏耗时、普通行 / 子代理内部行 / replaceRow
 *    插件行同契约，disclosure 与 navigation 为兄弟按钮且永不嵌套。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import * as React from 'react'
import { ensureHappyDom, waitForCondition } from './helpers/dom-harness.js'
import { resetServerClock } from '../src/lib/server-clock.js'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { makeTestStore } from './helpers/store.js'
import { readHostStyles } from './helpers/host-styles.js'
import type { ConversationEntry, ConversationLive, ToolViewProps } from '@helmx/protocol'
import type { FoldableStep, ToolTrace } from '../src/conversation/timeline-model.js'

const e = React.createElement

ensureHappyDom()
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as Record<string, unknown>).React = React
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { resetPluginClientCache, seedPluginClientModule } = await import('../src/lib/plugin-client.js')
const { useTimelineToolCalls } = await import('@helmx/plugin-client')
const { StatusLight, TimelineRow, TimelineRowAction } = await import('@helmx/ui')
const { ConversationTimeline } = await import('../src/conversation/ConversationTimeline.js')
const { ToolExpandedBody } = await import('../src/conversation/ToolExpandedBody.js')
const { TraceRow, StepGroup } = await import('../src/conversation/TimelineRows.js')
const { bashBodyData } = await import('../src/conversation/tool-body-model.js')

// ---------------------------------------------------------------------------
// 挂载工具
// ---------------------------------------------------------------------------

interface Mount {
  host: HTMLElement
  render: (element: React.ReactElement) => Promise<void>
  unmount: () => void
}

function createMount(): Mount {
  const container = document.createElement('div')
  document.body.appendChild(container)
  let root: Root | null = createRoot(container)
  return {
    host: container,
    render: async (element: React.ReactElement) => {
      await act(async () => {
        root?.render(element)
      })
    },
    unmount: () => {
      act(() => {
        root?.unmount()
        root = null
        container.remove()
      })
    },
  }
}

const store = makeTestStore()
const modalCalls: Array<{ kind: string; artifactId?: string }> = []
;(store.actions as unknown as { setActiveModal: (modal: { kind: string; artifactId?: string }) => void }).setActiveModal = (modal) => {
  modalCalls.push({ kind: modal.kind, artifactId: modal.artifactId })
}
;(store.actions as unknown as { openArtifactPreview: (opts: { artifactId: string }) => void }).openArtifactPreview = (opts) => {
  modalCalls.push({ kind: 'artifact-preview', artifactId: opts.artifactId })
}
;(store.actions as unknown as { openFilePreview: () => void }).openFilePreview = () => {
  modalCalls.push({ kind: 'workspace-file' })
}

function bodyUi(tool: ToolTrace): React.ReactElement {
  return e(HostStoreProviders, { value: store }, e(ToolExpandedBody, { tool, conversationId: 1 }))
}

function rowUi(tool: ToolTrace, defaultOpen = false): React.ReactElement {
  return e(
    HostStoreProviders,
    { value: store },
    e(TraceRow, { tool, conversationId: 1, defaultOpen }),
  )
}

function stepGroupUi(steps: FoldableStep[], active = false): React.ReactElement {
  return e(
    HostStoreProviders,
    { value: store },
    e(StepGroup, { steps, active, conversationId: 1 }),
  )
}

function trace(overrides: Partial<ToolTrace> = {}): ToolTrace {
  return { key: 't1', toolName: 'bash', status: 'done', isError: false, ...overrides }
}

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

/** 统计 pre 里的可见行数（SyntaxCode 高亮前后 textContent 行数一致）。 */
function preLineCount(host: HTMLElement, selector: string): number {
  const pre = host.querySelector(selector)
  return pre?.textContent?.split('\n').length ?? 0
}

// ---------------------------------------------------------------------------
// edit
// ---------------------------------------------------------------------------

test('edit running：显示Pending change hunks，不带文件行号', { timeout: 60_000 }, async () => {
  const m = createMount()
  try {
    await m.render(
      bodyUi(
        trace({
          toolName: 'edit',
          status: 'running',
          input: { path: '/a.ts', oldText: 'const a = 1\nrest', newText: 'const a = 2\nrest' },
        }),
      ),
    )
    assert.match(m.host.textContent ?? '', /Pending change hunks/)
    assert.equal(m.host.querySelectorAll('.trace-diff-num').length, 0, '待执行片段不得伪造文件行号')
    assert.ok(m.host.querySelector('.trace-diff-pending'), '使用片段差异形态')
    assert.ok(m.host.textContent?.includes('−'), '存在删除行符号')
    assert.ok(m.host.textContent?.includes('+'), '存在新增行符号')
  } finally {
    m.unmount()
  }

  const mBatch = createMount()
  try {
    await mBatch.render(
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
    assert.match(mBatch.host.textContent ?? '', /Pending change hunks/)
    assert.ok(mBatch.host.querySelector('.trace-diff-pending'), 'edits[] 批量编辑同样支持片段预览')
    assert.match(mBatch.host.textContent ?? '', /const b = 20/)
  } finally {
    mBatch.unmount()
  }
})

test('edit pending → success：完成且元数据合法后切换为内核真实差异（真实行号）', { timeout: 60_000 }, async () => {
  const m = createMount()
  try {
    const input = { path: '/a.ts', oldText: 'const a = 1', newText: 'const a = 2' }
    await m.render(bodyUi(trace({ toolName: 'edit', status: 'running', input })))
    assert.match(m.host.textContent ?? '', /Pending change hunks/)

    await m.render(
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
    assert.match(m.host.textContent ?? '', /Applied diff/)
    assert.match(m.host.textContent ?? '', /\/abs\/x\.ts/)
    const nums = [...m.host.querySelectorAll('.trace-diff-num')].map((n) => n.textContent)
    assert.ok(nums.includes('10'), '显示真实文件行号 10')
    assert.ok(m.host.querySelector('.trace-diff-row-remove'))
    assert.ok(m.host.querySelector('.trace-diff-row-add'))
    assert.ok(m.host.querySelector('.trace-diff-row-context'))
    assert.ok(m.host.querySelector('.trace-diff-pending') === null, '不再显示片段形态')
  } finally {
    m.unmount()
  }
})

test('edit completed with artifactId: renders applied diff cleanly alongside open-artifact button', { timeout: 60_000 }, async () => {
  const m = createMount()
  try {
    modalCalls.length = 0
    await m.render(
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
    )
    assert.match(m.host.textContent ?? '', /Applied diff/)
    assert.ok(m.host.querySelector('.callout-error') === null, 'valid artifactId meta must not show invalidMeta alert')
    assert.ok(m.host.querySelector('.trace-diff-row-add') !== null, 'applied diff rows render cleanly')
    const artifactBtn = [...m.host.querySelectorAll('button')].find((b) =>
      b.textContent?.trim() === 'Open full artifact',
    ) as HTMLButtonElement | undefined
    assert.ok(artifactBtn !== undefined, 'open-artifact button renders alongside applied diff')
    assert.equal(artifactBtn.title, 'art-edit-1')
    assert.equal(artifactBtn.classList.contains('btn-inline'), true)
    await act(async () => {
      artifactBtn.click()
    })
    assert.equal(modalCalls[0]?.kind, 'artifact-preview')
    assert.equal(modalCalls[0]?.artifactId, 'art-edit-1')
  } finally {
    m.unmount()
  }
})

test('edit failure：错误与请求的变更片段（执行失败不判定文件已变），绝不显示已应用差异', { timeout: 60_000 }, async () => {
  const m = createMount()
  try {
    await m.render(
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
    )
    assert.match(m.host.textContent ?? '', /edit_failed: oldText 在 \/a\.ts 中出现 2 次/)
    assert.match(m.host.textContent ?? '', /Requested change hunks \(execution failed; file state undetermined\)/)
    assert.doesNotMatch(m.host.textContent ?? '', /Applied diff/)
    assert.ok(m.host.querySelector('.trace-diff-num') === null, '失败态无文件行号')
    assert.ok(m.host.textContent?.includes('/a.ts'), '失败保留目标路径')
  } finally {
    m.unmount()
  }
})

test('edit 成功但元数据缺失/非法：显式诊断并默认展开原始数据，不伪造差异', { timeout: 60_000 }, async () => {
  const m = createMount()
  try {
    await m.render(
      bodyUi(
        trace({
          toolName: 'edit',
          input: { path: '/a.ts', oldText: 'x', newText: 'y' },
          presentationMeta: { path: '/a.ts', nodeId: 'local', replaced: true },
          resultText: 'edit_ok: /a.ts（节点 local）',
        }),
      ),
    )
    assert.match(m.host.textContent ?? '', /missing or invalid/)
    assert.ok(m.host.querySelector('.trace-diff') === null, '不渲染任何差异表')
    const rawBtn = m.host.querySelector('.trace-raw .btn-inline') as HTMLElement
    assert.ok(rawBtn)
    assert.equal(rawBtn.getAttribute('aria-expanded'), 'true', '原始数据默认展开')
    assert.match(m.host.textContent ?? '', /"oldText": "x"/)
    assert.match(m.host.textContent ?? '', /edit_ok: \/a\.ts/)
  } finally {
    m.unmount()
  }
})

test('edit unknown：与 running/done/error 区分，不虚构执行状态', { timeout: 60_000 }, async () => {
  const m = createMount()
  try {
    await m.render(
      bodyUi(trace({ toolName: 'edit', status: 'unknown', input: { path: '/a.ts', oldText: 'x', newText: 'y' } })),
    )
    assert.match(m.host.textContent ?? '', /Result unknown/)
    assert.doesNotMatch(m.host.textContent ?? '', /Pending change hunks/)
    assert.doesNotMatch(m.host.textContent ?? '', /Applied diff/)
  } finally {
    m.unmount()
  }
})

test('edit 已应用差异：单删单增行对词级加深', { timeout: 60_000 }, async () => {
  const m = createMount()
  try {
    await m.render(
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
    )
    assert.ok(m.host.querySelector('.trace-diff-word-remove'), 'remove 行词级加深')
    assert.ok(m.host.querySelector('.trace-diff-word-add'), 'add 行词级加深')
    const wordAdd = m.host.querySelector('.trace-diff-content .trace-diff-word-add')?.textContent
    assert.ok(wordAdd?.includes('2'), '加深的是变化词')
    assert.equal(m.host.querySelector('.trace-diff-row-remove .trace-diff-content')?.textContent, '−  const a = 1')
    assert.equal(m.host.querySelector('.trace-diff-row-add .trace-diff-content')?.textContent, '+  const a = 2')
  } finally {
    m.unmount()
  }
})

test('edit 服务端截断：如实提示不可取回；长差异折叠后可展开全部已传行', { timeout: 60_000 }, async () => {
  const m = createMount()
  try {
    const rows = Array.from({ length: 40 }, (_, i) =>
      i % 2 === 0
        ? { kind: 'remove' as const, oldLine: i + 1, text: `old ${i}` }
        : { kind: 'add' as const, newLine: i, text: `new ${i}` },
    )
    await m.render(
      bodyUi(
        trace({
          toolName: 'edit',
          input: { path: '/a.ts', oldText: 'x', newText: 'y' },
          presentationMeta: validEditMeta(rows, true),
        }),
      ),
    )
    assert.match(m.host.textContent ?? '', /cannot be recovered by expanding/, '服务端截断如实提示')
    assert.equal(m.host.querySelectorAll('.trace-diff-row').length, 32, '默认折叠到 32 行')
    const foldBtn = [...m.host.querySelectorAll('button')].find((b) => b.textContent?.includes('Expand remaining')) as HTMLButtonElement
    assert.ok(foldBtn)
    await act(async () => {
      foldBtn.click()
    })
    assert.equal(m.host.querySelectorAll('.trace-diff-row').length, 40, '展开后显示全部已传输行')
    const collapse = m.host.querySelector('.trace-diff-more') as HTMLButtonElement
    assert.match(collapse.textContent ?? '', /Collapse/)
    await act(async () => { collapse.click() })
    assert.equal(m.host.querySelectorAll('.trace-diff-row').length, 32, '展开后仍可收起')
  } finally {
    m.unmount()
  }
})

test('edit 大输入超预算：明确提示跳过差异计算，保留原始参数入口', { timeout: 60_000 }, async () => {
  const m = createMount()
  try {
    const huge = 'x'.repeat(70_000)
    await m.render(
      bodyUi(trace({ toolName: 'edit', status: 'running', input: { path: '/big.txt', oldText: huge, newText: 'y' } })),
    )
    assert.match(m.host.textContent ?? '', /Hunk diff not computed/)
    assert.ok(m.host.querySelector('.trace-diff') === null)
    const rawBtn = m.host.querySelector('.trace-raw .btn-inline') as HTMLElement
    assert.ok(rawBtn)
    await act(async () => {
      rawBtn.click()
    })
    assert.match(m.host.textContent ?? '', /"oldText"/, '原始参数完整保留')
  } finally {
    m.unmount()
  }
})

// ---------------------------------------------------------------------------
// write / read / bash
// ---------------------------------------------------------------------------

test('write：默认前 12 行 + 共 N 行 + 展开全部 + 复制完整源码', { timeout: 60_000 }, async () => {
  let clipboardText = ''
  const origClipboardDesc = Object.getOwnPropertyDescriptor(globalThis.navigator, 'clipboard')
  Object.defineProperty(globalThis.navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (text: string) => {
      clipboardText = text
    } },
  })
  const m = createMount()
  try {
    const content = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n')
    await m.render(
      bodyUi(trace({ toolName: 'write', status: 'running', input: { path: '/s/a.ts', content } })),
    )
    assert.match(m.host.textContent ?? '', /Pending write/)
    assert.equal(preLineCount(m.host, '.trace-code-sec pre'), 12, '默认前 12 行')
    const expand = [...m.host.querySelectorAll('button')].find((b) => b.textContent?.includes('Expand all')) as HTMLButtonElement
    assert.ok(expand)
    assert.match(expand.textContent ?? '', /Expand all \(20 lines\)/)
    await act(async () => {
      expand.click()
    })
    assert.equal(preLineCount(m.host, '.trace-code-sec pre'), 20, '展开后完整 20 行')
    const copy = [...m.host.querySelectorAll('button')].find((b) => b.textContent?.includes('Copy source')) as HTMLButtonElement
    assert.ok(copy)
    await act(async () => {
      copy.click()
    })
    assert.equal(clipboardText, content, '复制的是完整源码')
  } finally {
    m.unmount()
    if (origClipboardDesc !== undefined) {
      Object.defineProperty(globalThis.navigator, 'clipboard', origClipboardDesc)
    } else {
      delete (globalThis.navigator as unknown as Record<string, unknown>).clipboard
    }
  }
})

test('write：失败显示执行失败与错误详情（不断言未写入）；成功显示写入内容与字节事实', { timeout: 60_000 }, async () => {
  const m = createMount()
  try {
    await m.render(
      bodyUi(
        trace({
          toolName: 'write',
          status: 'error',
          isError: true,
          input: { path: '/s/a.ts', content: 'x' },
          resultText: 'write_failed: node_offline: 节点 n1 离线',
        }),
      ),
    )
    assert.match(m.host.textContent ?? '', /Write content \(execution failed\)/, '失败不标“未写入”（artifact 登记失败时文件可能已写成功）')
    assert.match(m.host.textContent ?? '', /write_failed/)
    assert.match(m.host.textContent ?? '', /\/s\/a\.ts/, '失败保留目标路径')
  } finally {
    m.unmount()
  }
  const m2 = createMount()
  try {
    await m2.render(
      bodyUi(
        trace({
          toolName: 'write',
          input: { path: '/s/a.ts', content: 'x' },
          presentationMeta: { path: '/s/a.ts', nodeId: 'local', bytesWritten: 1024 },
        }),
      ),
    )
    assert.match(m2.host.textContent ?? '', /Write content/)
    assert.match(m2.host.textContent ?? '', /wrote 1\.0 KiB/)
  } finally {
    m2.unmount()
  }
})

test('read：spill 输出不做源码高亮并保留产物入口；普通结果按路径语言高亮', { timeout: 60_000 }, async () => {
  const m = createMount()
  try {
    const spillText = 'head line\n…[输出超长，已截断…]\n[Artifact] id=abc-1 path=x（调用工具 read_artifact 获取全文）'
    await m.render(
      bodyUi(
        trace({
          toolName: 'read',
          input: { path: 'src/big.log' },
          resultText: spillText,
          presentationMeta: { path: '/abs/src/big.log', nodeId: 'local' },
          artifactRef: 'abc-1',
        }),
      ),
    )
    assert.match(m.host.textContent ?? '', /with artifact references/)
    assert.match(m.host.textContent ?? '', /Showing a head preview only; full content is saved as an artifact\./)
    assert.ok(m.host.querySelector('.trace-code-sec') === null, 'spill 不走语法高亮形态')
    const artifactBtn = [...m.host.querySelectorAll('button')].find((b) => b.textContent === 'Open full artifact') as HTMLButtonElement
    assert.ok(artifactBtn, '保留打开完整产物入口')
    assert.equal(artifactBtn.title, 'abc-1')
    assert.equal(artifactBtn.classList.contains('btn-inline'), true)
    modalCalls.length = 0
    await act(async () => {
      artifactBtn.click()
    })
    assert.equal(modalCalls[0]?.artifactId, 'abc-1')

    await m.render(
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
    assert.match(m.host.textContent ?? '', /Output too long; full content saved as an artifact — showing a short preview/)
    assert.doesNotMatch(m.host.textContent ?? '', /Showing a head preview only/)
  } finally {
    m.unmount()
  }
  const m2 = createMount()
  try {
    await m2.render(
      bodyUi(
        trace({
          toolName: 'read',
          input: { path: 'src/x.py' },
          resultText: 'print("hi")\n',
          presentationMeta: { path: '/abs/src/x.py', nodeId: 'local' },
        }),
      ),
    )
    assert.match(m2.host.textContent ?? '', /Read result/)
    assert.ok(m2.host.querySelector('.trace-code-sec pre'), '普通结果走源码预览')
    assert.equal(preLineCount(m2.host, '.trace-code-sec pre'), 1)
  } finally {
    m2.unmount()
  }

  const mImg = createMount()
  try {
    await mImg.render(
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
    assert.match(mImg.host.textContent ?? '', /Image attachment/)
    assert.match(mImg.host.textContent ?? '', /image\/png/)
    assert.doesNotMatch(mImg.host.textContent ?? '', /Expand full text/)
    assert.ok(mImg.host.querySelector('.trace-code-sec') === null, '图片附件不走源码高亮分支')
  } finally {
    mImg.unmount()
  }

  const mUnsup = createMount()
  try {
    await mUnsup.render(
      bodyUi(
        trace({
          toolName: 'read',
          input: { path: 'diagram.png' },
          presentationMeta: { path: '/abs/diagram.png', nodeId: 'local', imageUnsupportedByModel: 'text-only-1' },
        }),
      ),
    )
    assert.match(mUnsup.host.textContent ?? '', /text-only-1/)
  } finally {
    mUnsup.unmount()
  }
})

test('bash：命令可复制；输出默认尾 8 行、标注折叠前 N 行、可展开全部；退出码如实', { timeout: 60_000 }, async () => {
  let clipboardText = ''
  const origClipboardDesc = Object.getOwnPropertyDescriptor(globalThis.navigator, 'clipboard')
  Object.defineProperty(globalThis.navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (text: string) => {
      clipboardText = text
    } },
  })
  const m = createMount()
  try {
    const output = Array.from({ length: 20 }, (_, i) => `out ${i + 1}`).join('\n')
    await m.render(
      bodyUi(
        trace({
          toolName: 'bash',
          input: { command: 'pnpm test --filter @helmx/web' },
          resultText: output,
          presentationMeta: { ok: false, exitCode: 2, timedOut: false },
        }),
      ),
    )
    assert.match(m.host.querySelector('.trace-cmd-head code')?.textContent ?? '', /pnpm test --filter @helmx\/web/)
    assert.match(m.host.textContent ?? '', /Exit code 2\(non-zero\)/, '非零退出码如实展示')
    const pres = [...m.host.querySelectorAll('pre')].filter((p) => p.closest('.trace-cmd-head') === null)
    const outPre = pres.find((p) => p.textContent?.includes('out 20'))
    assert.ok(outPre)
    assert.equal(outPre?.textContent?.split('\n').length, 8, '默认输出尾 8 行')
    assert.match(m.host.textContent ?? '', /12 lines collapsed above/)
    assert.ok(m.host.textContent?.includes('out 20') && !m.host.textContent?.includes('out 5'), '仅显示尾部行')
    const expand = [...m.host.querySelectorAll('button')].find((b) => b.textContent?.includes('Expand all')) as HTMLButtonElement
    await act(async () => {
      expand.click()
    })
    assert.ok(m.host.textContent?.includes('out 5'), '展开后可见全部输出')
    const copy = m.host.querySelector('.trace-cmd-head button') as HTMLButtonElement
    await act(async () => {
      copy.click()
    })
    assert.equal(clipboardText, 'pnpm test --filter @helmx/web', '复制完整命令')
  } finally {
    m.unmount()
    if (origClipboardDesc !== undefined) {
      Object.defineProperty(globalThis.navigator, 'clipboard', origClipboardDesc)
    } else {
      delete (globalThis.navigator as unknown as Record<string, unknown>).clipboard
    }
  }
})

test('bash：运行中无输出如实提示，不伪造输出', { timeout: 60_000 }, async () => {
  const m = createMount()
  try {
    await m.render(bodyUi(trace({ toolName: 'bash', status: 'running', input: { command: 'sleep 1' } })))
    assert.match(m.host.textContent ?? '', /Executing; no output yet/)
  } finally {
    m.unmount()
  }
})

test('bash：非零退出且仅含合成空输出标记时，去重不渲染多余 pre 代码块；真实输出或不同文本仍保留', { timeout: 60_000 }, async () => {
  const syntheticTrace = trace({
    toolName: 'bash',
    status: 'error',
    isError: true,
    input: { command: 'exit 7' },
    resultText: '[exit code 7 (no output)]',
    presentationMeta: { ok: false, exitCode: 7, timedOut: false, nodeId: 'local', cwd: '/repo' },
  })
  const parsed = bashBodyData(syntheticTrace)
  assert.equal(parsed.output, undefined, '合成空输出标记应在 bashBodyData 中视为无真实输出')
  assert.equal(parsed.exitCode, 7)

  const m = createMount()
  try {
    await m.render(bodyUi(syntheticTrace))
    assert.match(m.host.textContent ?? '', /Exit code 7\(non-zero\)/)
    assert.match(m.host.textContent ?? '', /\(no output\)/)
    assert.equal(m.host.querySelectorAll('pre').length, 0, '未展开 Raw data 时不得渲染多余 <pre> 代码块')
    assert.equal(
      [...m.host.querySelectorAll('button')].some((b) => b.textContent?.includes('Copy output')),
      false,
      '无真实输出时不渲染 Copy output 按钮',
    )

    // 展开 Raw data 仍诚实保留模型通道原始 resultText
    const rawBtn = m.host.querySelector('.trace-raw .btn-inline') as HTMLButtonElement
    assert.ok(rawBtn)
    await act(async () => {
      rawBtn.click()
    })
    assert.match(m.host.textContent ?? '', /\[exit code 7 \(no output\)\]/)

    // 真实输出（或退出码不匹配 / 含换行）仍正常渲染 <pre>
    const realWithNewline = trace({
      toolName: 'bash',
      status: 'error',
      isError: true,
      input: { command: 'echo "[exit code 7 (no output)]"; exit 7' },
      resultText: '[exit code 7 (no output)]\n',
      presentationMeta: { ok: false, exitCode: 7, timedOut: false },
    })
    assert.equal(bashBodyData(realWithNewline).output, '[exit code 7 (no output)]\n')
    await m.render(bodyUi(realWithNewline))
    assert.equal(m.host.querySelectorAll('.code-block-pre').length > 0, true, '含真实换行输出仍应渲染 <pre>')
  } finally {
    m.unmount()
  }
})

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------

test('通用工具：键值展示多行入参；原始数据展开保留完整 JSON 与原始输出', { timeout: 60_000 }, async () => {
  const m = createMount()
  try {
    await m.render(
      bodyUi(
        trace({
          toolName: 'gate',
          input: { question: '是否继续部署？', options: ['继续', '终止'], context: 'step1\nstep2' },
          resultText: 'approved',
          presentationMeta: { decision: '继续' },
        }),
      ),
    )
    assert.match(m.host.textContent ?? '', /是否继续部署？/)
    assert.ok(m.host.querySelector('.trace-kv'), '键值形态渲染')
    const rawBtn = m.host.querySelector('.trace-raw .btn-inline') as HTMLElement
    assert.equal(rawBtn.getAttribute('aria-expanded'), 'false', '原始数据默认收起')
    await act(async () => {
      rawBtn.click()
    })
    const text = m.host.textContent ?? ''
    assert.match(text, /"question": "是否继续部署？"/, '完整 JSON 入参不丢')
    assert.match(text, /"decision": "继续"/, '结构化结果保留')
    assert.match(text, /approved/, '原始输出保留')
  } finally {
    m.unmount()
  }
})

// ---------------------------------------------------------------------------
// TraceRow 集成（无插件接管使用内置体；tool.view 接管行为不变）
// ---------------------------------------------------------------------------

test('TraceRow：无插件接管时点击展开内置展开体，再点击收起', { timeout: 60_000 }, async () => {
  const m = createMount()
  try {
    await m.render(rowUi(trace({ toolName: 'bash', input: { command: 'ls' }, resultText: 'a\nb' })))
    const row = m.host.querySelector('button.helmx-timeline-row-body') as HTMLButtonElement
    assert.equal(row.tagName, 'BUTTON', '公共 TimelineRow 用真实按钮承接折叠，不再用 div[role=button]')
    await act(async () => {
      row.click()
    })
    assert.ok(m.host.querySelector('.trace-expanded-body'), '展开内置体')
    assert.match(m.host.textContent ?? '', /Raw data/)
    await act(async () => {
      row.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      row.click()
    })
    assert.ok(m.host.querySelector('.trace-expanded-body') === null, '再次点击收起')
  } finally {
    m.unmount()
  }
})

test('TraceRow：运行中行右侧仅显示实时耗时秒表，无锚点留空不编造', { timeout: 60_000 }, async () => {
  resetServerClock()
  const m = createMount()
  try {
    // 2 分钟锚点：分钟档取整对渲染毫秒级延迟不敏感（120.0s~120.9s 均为 2m0s）
    await m.render(rowUi(trace({ status: 'running', startedAt: Date.now() - 120_000 })))
    const right = m.host.querySelector('.helmx-timeline-row-trailing')
    assert.ok(right, '运行中行右侧耗时区存在')
    // 左侧转圈已表意运行中：右侧不再重复状态文案，只显示秒表
    assert.match(right!.textContent ?? '', /^\d+m\d+s$/, '仅实时耗时')
    assert.ok(right!.querySelector('.tabular-nums'), '耗时使用等宽数字防抖宽')

    // entry 未到达的短暂窗口：无 startedAt 时不编造起点，右侧留空
    await m.render(rowUi(trace({ status: 'running' })))
    const noAnchor = m.host.querySelector('.helmx-timeline-row-trailing')
    assert.equal(noAnchor?.textContent ?? '', '')

    // 工具落定后回退为累计耗时
    await m.render(rowUi(trace({ status: 'done', durationMs: 1500 })))
    const settled = m.host.querySelector('.helmx-timeline-row-trailing')
    assert.match(settled?.textContent ?? '', /1\.5s/)
  } finally {
    m.unmount()
  }
})

test('TraceRow：tool.view inline 保留原始数据入口，不提供宿主专属展开体', { timeout: 60_000 }, async () => {
  const m = createMount()
  try {
    await m.render(
      rowUi(
        trace({
          toolName: 'subagent',
          input: { prompt: '保留插件的原始输入' },
          resultText: '原始派工结果',
          toolView: { pluginId: 'builtin:workflow', spec: { id: 'subagent-view', toolNames: ['subagent'] } },
        }),
      ),
    )
    const row = m.host.querySelector('button.helmx-timeline-row-body') as HTMLButtonElement
    assert.ok(row)
    assert.equal(row.tagName, 'BUTTON', '保留原有可展开工具行（公共 TimelineRow）')
    assert.ok(m.host.querySelector('.trace-toolview'), '插件视图仍在行下方渲染')
    await act(async () => {
      row.click()
    })
    assert.ok(m.host.querySelector('.trace-expanded-body'), '可查看原始数据')
    assert.ok(m.host.querySelector('.trace-tool-body') === null, '插件不被宿主专属展开体接管')
    assert.match(m.host.textContent ?? '', /保留插件的原始输入/)
    assert.match(m.host.textContent ?? '', /原始派工结果/)
  } finally {
    m.unmount()
  }
})

test('TraceRow：单行统计 write 行数与 edit +N −N；无统计不渲染徽标', { timeout: 60_000 }, async () => {
  const m = createMount()
  try {
    await m.render(rowUi(trace({ toolName: 'write', input: { path: '/a', content: 'a\nb\nc' } })))
    const stats = m.host.querySelector('.trace-row-stats')
    assert.match(stats?.textContent ?? '', /3 lines/)

    await m.render(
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
    const editStats = m.host.querySelector('.trace-row-stats')
    assert.match(editStats?.textContent ?? '', /\+2/)
    assert.match(editStats?.textContent ?? '', /−1/)
    assert.match(editStats?.getAttribute('title') ?? '', /Applied diff/)

    await m.render(rowUi(trace({ toolName: 'bash', input: { command: 'ls' } })))
    assert.ok(m.host.querySelector('.trace-row-stats') === null, '无统计不渲染徽标')
  } finally {
    m.unmount()
  }
})

test('原型属性同名工具走通用展示，不误当作内置 React 组件', { timeout: 60_000 }, async () => {
  const m = createMount()
  try {
    for (const toolName of ['toString', 'constructor', '__proto__']) {
      await m.render(bodyUi(trace({ toolName, input: { query: '真实参数' }, resultText: '真实输出' })))
      assert.match(m.host.textContent ?? '', /真实参数/)
      assert.match(m.host.textContent ?? '', /真实输出/)
    }
  } finally {
    m.unmount()
  }
})

test('TraceRow：摘要完整渲染命令首行且不按字符数截断，宽度裁剪交给 CSS 省略', { timeout: 60_000 }, async () => {
  const style = document.createElement('style')
  style.textContent = readHostStyles()
  document.head.appendChild(style)
  const m = createMount()
  try {
    const longCommand = 'cd /root/code/helm && (ls -l /proc/[0-9]*/cwd 2>/dev/null | rg -c helm) && echo done'
    assert.ok(longCommand.length > 60, 'fixture must exceed the retired 60-char cap')
    await m.render(rowUi(trace({ toolName: 'bash', input: { command: `${longCommand}\n# 说明行不进摘要` } })))
    const left = m.host.querySelector<HTMLElement>('.helmx-timeline-row-content')
    const name = m.host.querySelector<HTMLElement>('.helmx-timeline-row-title')
    const summary = m.host.querySelector<HTMLElement>('.helmx-timeline-row-summary')
    assert.ok(left !== null && name !== null && summary !== null)
    assert.equal(summary.textContent, longCommand, '摘要 = 命令首行全文，不手动拼 …')
    assert.equal(name.textContent, 'bash')

    // 工具名是主标识：永不收缩、永不省略（窄屏长摘要下完整显示 bash 而非 b...），允许换行；
    // 摘要是唯一可让出空间并以省略号裁剪的节点。
    const leftStyle = getComputedStyle(left)
    const nameStyle = getComputedStyle(name)
    const summaryStyle = getComputedStyle(summary)
    assert.equal(nameStyle.flexShrink, '0', '工具名永不收缩')
    assert.notEqual(nameStyle.textOverflow, 'ellipsis', '工具名永不省略号')
    assert.notEqual(nameStyle.whiteSpace, 'nowrap', '工具名允许换行而非截断')
    assert.ok(nameStyle.maxWidth === '100%' , '工具名最多占满内容区，不被 max-width 截断')
    // 单行省略模式 flex: 1 1 0：basis 0 让摘要永不触发布局换行，grow 1 填满剩余宽度后以省略号裁剪
    assert.ok(summaryStyle.flexShrink === '1', '摘要可收缩')
    assert.ok(summaryStyle.flexGrow === '1', '摘要以 basis 0 + grow 1 填满剩余空间（不按内容宽触发换行）')
    assert.ok(summaryStyle.flexBasis === '0px' || summaryStyle.flexBasis === '0%', '摘要 flex-basis 为 0')
    assert.ok(summaryStyle.minWidth === '0' || summaryStyle.minWidth === '0px')
    assert.equal(summaryStyle.textOverflow, 'ellipsis')
    assert.ok(leftStyle.minWidth === '0' || leftStyle.minWidth === '0px')
    // 祖先（body / content）不再 overflow:hidden 裁切；行内唯一裁切点是 summary 自身的省略号
    assert.ok(['', 'visible'].includes(leftStyle.overflow), 'content 不裁切子元素')
    assert.ok(['', 'visible'].includes(getComputedStyle(left.closest('.helmx-timeline-row-body')!).overflow), 'body 不裁切子元素')
    assert.equal(summaryStyle.overflow, 'hidden', 'summary 自身是唯一裁切点')
    // 宿主样式表不含任何隐藏 / 封顶耗时与状态的规则（窄栏同样完整）
    assert.doesNotMatch(readHostStyles(), /\.helmx-timeline-row-trailing\s*\{[^}]*display:\s*none/)
    assert.doesNotMatch(readHostStyles(), /\.helmx-timeline-row-trailing\s*\{[^}]*max-inline-size/)
  } finally {
    m.unmount()
    style.remove()
  }
})

// ---------------------------------------------------------------------------
// TraceRow 左侧 chevron 折叠指示器与 StepGroup 折叠错误徽标 / 总耗时
// ---------------------------------------------------------------------------

test('TraceRow：公共行由真实按钮承接，四区顺序固定，chevron 位于 leading 区首位并随展开切换，result 区只放耗时文本', { timeout: 60_000 }, async () => {
  const m = createMount()
  try {
    await m.render(
      rowUi(trace({ toolName: 'bash', status: 'done', durationMs: 120, input: { command: 'ls' }, resultText: 'ok' })),
    )
    const row = m.host.querySelector('button.helmx-timeline-row-body') as HTMLButtonElement
    assert.ok(row !== null, '公共行主体是真实按钮')
    assert.equal(row.tagName, 'BUTTON')
    assert.equal(row.getAttribute('aria-expanded'), 'false')
    // 四区顺序：leading（chevron + 图标）→ content（标题）→ result（耗时）
    assert.deepEqual(
      [...row.children].map((el) => el.classList[0]),
      ['helmx-timeline-row-leading', 'helmx-timeline-row-content', 'helmx-timeline-row-result'],
      'body 子元素按 leading / content / result 排列',
    )
    const leadingEl = row.querySelector('.helmx-timeline-row-leading')
    const chevronCollapsed = leadingEl?.firstElementChild
    assert.ok(chevronCollapsed?.classList.contains('helmx-timeline-row-chevron') === true, 'chevron 是 leading 区首个子元素')
    assert.ok(chevronCollapsed?.classList.contains('lucide-chevron-right') === true, '收起态为 chevron-right')
    assert.ok(leadingEl?.children[1]?.classList.contains('helmx-timeline-row-icon') === true, 'chevron 之后紧跟状态图标')
    assert.ok(leadingEl?.children[1]?.querySelector('.lucide-check') !== null, 'done → check')
    assert.equal(row.querySelector('.helmx-timeline-row-content')?.firstElementChild?.classList.contains('helmx-timeline-row-title'), true, 'content 区以工具名开头')
    const rightEl = row.querySelector('.helmx-timeline-row-trailing')
    assert.equal(rightEl?.textContent, '120ms', '右侧纯耗时文本')
    assert.equal(rightEl?.children.length, 0, '右侧只保留耗时文本')
    assert.ok(rightEl?.parentElement?.classList.contains('helmx-timeline-row-result'), '耗时位于 result 区')

    await act(async () => {
      row.click()
    })
    assert.equal(row.getAttribute('aria-expanded'), 'true')
    assert.equal(rightEl?.textContent, '120ms')
    const chevronExpanded = leadingEl?.firstElementChild
    assert.ok(chevronExpanded?.classList.contains('lucide-chevron-down') === true, '展开态切换为 chevron-down')

    // right 为空串（unknown 状态且无耗时）：右侧不渲染任何子节点，chevron 仍留在左侧
    await m.render(rowUi(trace({ toolName: 'bash', status: 'unknown', isError: false })))
    const unknownRight = m.host.querySelector('.helmx-timeline-row-trailing')
    assert.ok(unknownRight === null, '无耗时不渲染右侧区')
    const unknownLeft = m.host.querySelector('.helmx-timeline-row-content')
    assert.ok(unknownLeft?.querySelector('.helmx-timeline-row-title')?.textContent === 'bash', '工具名完整保留')
    const unknownLeading = m.host.querySelector('.helmx-timeline-row-leading')
    assert.ok(unknownLeading?.firstElementChild?.classList.contains('helmx-timeline-row-chevron') === true)
    assert.ok(unknownLeading?.children[1]?.querySelector('.lucide-circle') !== null, 'unknown 状态图标 circle 同样紧随 chevron')
  } finally {
    m.unmount()
  }
})

test('ask_user 行：chevron 同样位于 leading 区首位，结果徽标进 result 区', { timeout: 60_000 }, async () => {
  const m = createMount()
  try {
    await m.render(
      rowUi(trace({
        toolName: 'ask_user',
        status: 'done',
        input: { question: '继续采用方案 A 吗？' },
        presentationMeta: { title: '继续采用方案 A 吗？', questionCount: 1, outcome: 'answered' },
      })),
    )
    const row = m.host.querySelector('button.helmx-timeline-row-body') as HTMLButtonElement | null
    assert.ok(row !== null, 'ask_user 行复用公共 TimelineRow')
    assert.equal(row.tagName, 'BUTTON')
    assert.equal(row.getAttribute('aria-expanded'), 'false')
    // 可访问名称引用真实节点：标题、问题摘要与回答结果徽标（读屏可读出「问题 · 问题正文 · 已回复」）
    const nameParts = (row.getAttribute('aria-labelledby') ?? '').split(' ').map((id) => document.getElementById(id)?.textContent ?? '')
    assert.deepEqual(nameParts, ['Question', '继续采用方案 A 吗？', 'Replied'])
    const leftEl = row.querySelector('.helmx-timeline-row-content')
    const leadingEl = row.querySelector('.helmx-timeline-row-leading')
    assert.ok(leadingEl?.firstElementChild?.classList.contains('helmx-timeline-row-chevron') === true, 'chevron 在 leading 区首位')
    assert.ok(leadingEl?.firstElementChild?.classList.contains('lucide-chevron-right') === true)
    assert.match(leftEl?.textContent ?? '', /继续采用方案 A 吗？/, '问题摘要仍在左侧内容区')
    const rightEl = row.querySelector('.helmx-timeline-row-status')
    assert.ok(rightEl !== null)
    assert.ok(rightEl?.querySelector('.helmx-timeline-row-chevron') === null, '右侧不再出现 chevron')
    assert.ok(rightEl?.querySelector('.badge') !== null, '右侧保留结果徽标')
    await act(async () => {
      row.click()
    })
    assert.equal(row.getAttribute('aria-expanded'), 'true')
    assert.ok(leadingEl?.firstElementChild?.classList.contains('lucide-chevron-down') === true, '展开后切换为 chevron-down')
  } finally {
    m.unmount()
  }
})

test('StepGroup：收起且含失败工具时展示失败徽标与总耗时；展开后隐藏失败徽标并保留总耗时', { timeout: 60_000 }, async () => {
  const m = createMount()
  try {
    const steps: FoldableStep[] = [
      { kind: 'thinking', thinking: { key: 'th1', text: '先检查环境' } },
      { kind: 'tool', tool: trace({ key: 't1', toolName: 'read', status: 'done', durationMs: 120, input: { path: '/a' } }) },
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
    await m.render(stepGroupUi(steps, false))

    const summaryBtn = m.host.querySelector('.trace-group > .helmx-timeline-row-container .helmx-timeline-row button.helmx-timeline-row-body') as HTMLButtonElement
    assert.ok(summaryBtn !== null)
    assert.equal(summaryBtn.getAttribute('aria-expanded'), 'false')
    const summaryRoot = summaryBtn.closest('.helmx-timeline-row') as HTMLElement
    assert.equal(summaryRoot.hasAttribute('data-error'), true, '收起且含失败时加错误修饰')
    assert.match(summaryBtn.textContent ?? '', /Thinking and execution \(3 steps\)/)
    const nameParts = (summaryBtn.getAttribute('aria-labelledby') ?? '').split(' ').map((id) => document.getElementById(id)?.textContent ?? '')
    assert.deepEqual(nameParts, ['Thinking and execution (3 steps)', '1 failed', '1.5s'], '可访问名称含步数、失败数与总耗时')

    const errorBadge = summaryBtn.querySelector('.helmx-timeline-row-status .badge')
    assert.equal(errorBadge?.textContent, '1 failed')
    const meta = summaryBtn.querySelector('.helmx-timeline-row-trailing.tabular-nums')
    assert.equal(meta?.textContent, '1.5s')
    assert.equal(summaryBtn.querySelectorAll('.helmx-timeline-row-trailing').length, 1)
    assert.doesNotMatch(summaryBtn.textContent ?? '', /Model|Tools/)

    // 展开后：隐藏组级失败徽标与错误修饰（组内失败行直接标红），保留总耗时
    await act(async () => {
      summaryBtn.click()
    })
    assert.equal(summaryBtn.getAttribute('aria-expanded'), 'true')
    assert.equal(summaryRoot.hasAttribute('data-error'), false)
    assert.ok(summaryBtn.querySelector('.helmx-timeline-row-status') === null, '展开后隐藏失败徽标')
    assert.equal(summaryBtn.querySelector('.helmx-timeline-row-trailing')?.textContent, '1.5s', 'The cumulative total remains visible when expanded')
    assert.ok(m.host.querySelector('.trace-group-steps .helmx-timeline-row[data-error]') !== null)

    // 再次收起：恢复错误徽标与修饰
    await act(async () => {
      summaryBtn.click()
    })
    assert.equal(summaryBtn.getAttribute('aria-expanded'), 'false')
    assert.equal(summaryRoot.hasAttribute('data-error'), true)
    assert.equal(summaryBtn.querySelector('.helmx-timeline-row-status .badge')?.textContent, '1 failed')
  } finally {
    m.unmount()
  }
})

test('StepGroup: one total with localized timing details on hover and keyboard focus', { timeout: 60_000 }, async () => {
  const m = createMount()
  const localeStore = makeTestStore({ locale: 'en' })
  const steps: FoldableStep[] = [
    { kind: 'thinking', thinking: { key: 'th1', text: 'Check the workspace', responseDurationMs: 3200 } },
    { kind: 'tool', tool: trace({ key: 't1', durationMs: 5000 }) },
    { kind: 'tool', tool: trace({ key: 't2', durationMs: 5000, status: 'error', isError: true }) },
  ]
  try {
    await m.render(e(HostStoreProviders, { value: localeStore }, e(StepGroup, {
      steps, active: false, conversationId: 1,
    })))
    const summaryBtn = m.host.querySelector<HTMLButtonElement>('.trace-group > .helmx-timeline-row-container .helmx-timeline-row button.helmx-timeline-row-body')!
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
    assert.equal(summaryBtn.getAttribute('aria-expanded'), 'false', 'Hover must not expand the steps')
    assert.equal(summaryBtn.getAttribute('aria-describedby'), details.id)

    await act(async () => { localeStore.setLocale('zh-CN') })
    assert.equal(summaryBtn.querySelector('.helmx-timeline-row-status .badge')?.textContent, '1 失败')
    assert.equal(summaryBtn.querySelector('.helmx-timeline-row-trailing')?.textContent, '13.2s')
    assert.doesNotMatch(summaryBtn.textContent ?? '', /模型|工具|含|项失败/)
    const localizedDetails = document.querySelector('[role="tooltip"]')!
    assert.match(localizedDetails.textContent ?? '', /模型 3\.2s/)
    assert.match(localizedDetails.textContent ?? '', /工具 10\.0s/)
    assert.match(localizedDetails.textContent ?? '', /累计耗时/)

    await act(async () => { summaryBtn.click() })
    await waitForCondition(() => document.querySelector('[role="tooltip"]') === null)
    assert.equal(summaryBtn.getAttribute('aria-expanded'), 'true')
    await act(async () => { summaryBtn.focus() })
    await waitForCondition(() => document.querySelector('[role="tooltip"]') !== null)
    assert.match(document.querySelector('[role="tooltip"]')?.textContent ?? '', /模型 3\.2s/)
    assert.equal(summaryBtn.getAttribute('aria-expanded'), 'true', 'Keyboard focus must not toggle the steps')
  } finally {
    localStorage.removeItem('helmx:locale')
    m.unmount()
  }
})

test('StepGroup：进行中（active=true）不显示总耗时，单思考步委派 ThinkingRow 不嵌套摘要', { timeout: 60_000 }, async () => {
  const m = createMount()
  try {
    const steps: FoldableStep[] = [
      {
        kind: 'tool',
        tool: trace({ key: 't1', toolName: 'bash', status: 'error', isError: true, durationMs: 400 }),
      },
      {
        kind: 'tool',
        tool: trace({ key: 't2', toolName: 'read', status: 'running' }),
      },
    ]
    await m.render(stepGroupUi(steps, true))
    const summaryBtn = m.host.querySelector('.trace-group > .helmx-timeline-row-container .helmx-timeline-row button.helmx-timeline-row-body') as HTMLButtonElement
    assert.equal(summaryBtn.getAttribute('aria-expanded'), 'true')
    assert.match(summaryBtn.textContent ?? '', /Thinking and executing \(2 steps\)…/)
    assert.ok(summaryBtn.querySelector('.helmx-timeline-row-trailing') === null, '进行中不显示总耗时')
    assert.ok(summaryBtn.querySelector('.helmx-timeline-row-status') === null, '展开态不显示失败徽标')

    // 进行中手动收起：已有失败可显示失败徽标，但仍不显示总耗时
    await act(async () => {
      summaryBtn.click()
    })
    assert.equal(summaryBtn.getAttribute('aria-expanded'), 'false')
    assert.equal(summaryBtn.querySelector('.helmx-timeline-row-status .badge')?.textContent, '1 failed')
    assert.ok(summaryBtn.querySelector('.helmx-timeline-row-trailing') === null, 'active=true 时收起仍不显示总耗时')

    // Settled groups show one bare cumulative duration; the tooltip carries the breakdown.
    await m.render(
      stepGroupUi(
        [
          steps[0]!,
          { kind: 'tool', tool: trace({ key: 't2', toolName: 'read', status: 'done', durationMs: 100 }) },
        ],
        false,
      ),
    )
    const settledBtn = m.host.querySelector<HTMLButtonElement>('.trace-group > .helmx-timeline-row-container .helmx-timeline-row button.helmx-timeline-row-body')!
    assert.equal(settledBtn.getAttribute('aria-expanded'), 'false')
    assert.equal(settledBtn.querySelector('.helmx-timeline-row-trailing')?.textContent, '500ms')

    // 单步 thinking 保持早退 ThinkingRow，不出现 "(1 步)" 或组徽标
    await m.render(stepGroupUi([{ kind: 'thinking', thinking: { key: 'only', text: '单步思路' } }], false))
    const singleBtn = m.host.querySelector('.trace-group > .helmx-timeline-row-container .helmx-timeline-row button.helmx-timeline-row-body') as HTMLButtonElement
    assert.equal(singleBtn.querySelector('.helmx-timeline-row-title')?.textContent, 'Thinking')
    assert.ok(singleBtn.querySelector('.helmx-timeline-row-status') === null)
    assert.ok(singleBtn.querySelector('.helmx-timeline-row-trailing') === null)
  } finally {
    m.unmount()
  }
})

// ---------------------------------------------------------------------------
// 时间线小卡片结构回归：完整工具名 / 完整耗时 / 仅摘要可省略 / 窄栏双层 / 兄弟按钮
// 普通工具行与子代理会话内部工具行走同一个 TraceRow，结构断言对两者一致生效。
// ---------------------------------------------------------------------------

/** 断言一行公共 TimelineRow 的四区结构契约（普通行 / replaceRow 行 / 子代理内部行共用）。 */
function assertRowStructure(host: HTMLElement, expected: { title: string; elapsed: string; summary: string }): void {
  const row = host.querySelector<HTMLElement>('.helmx-timeline-row')
  assert.ok(row !== null, '渲染公共 TimelineRow')
  // 容器边界由公共组件 wrapper 自建：行按自身可用宽度触发窄栏双层，不依赖宿主 container-type 祖先
  const wrapper = row.parentElement
  assert.ok(wrapper?.classList.contains('helmx-timeline-row-container'), '行外层是公共容器 wrapper')
  assert.ok(getComputedStyle(wrapper!).containerType === 'inline-size', 'wrapper 是容器查询边界')
  assert.notEqual(getComputedStyle(row).containerType, 'inline-size', '行自身不是自己的容器（容器不是自己的后代）')
  const body = row.querySelector<HTMLElement>('.helmx-timeline-row-body')
  assert.ok(body !== null, '行体存在')
  assert.deepEqual(
    [...body.children].map((el) => el.classList[0]),
    ['helmx-timeline-row-leading', 'helmx-timeline-row-content', 'helmx-timeline-row-result'],
    '四区顺序：leading → content → result',
  )
  assert.ok(body.querySelector('.helmx-timeline-row-leading .helmx-timeline-row-chevron') !== null, 'leading 区含折叠 chevron')
  const title = body.querySelector<HTMLElement>('.helmx-timeline-row-title')
  assert.ok(title?.textContent === expected.title, `工具名完整显示（${expected.title}），不得被截成首字母`)
  assert.ok(title?.getAttribute('title') === null, '工具名不依赖 title 属性补全，正文即完整')
  const summary = body.querySelector<HTMLElement>('.helmx-timeline-row-summary')
  assert.ok(summary?.textContent === expected.summary, '摘要完整写入 DOM，裁剪只交给 CSS')
  const trailing = body.querySelector<HTMLElement>('.helmx-timeline-row-result .helmx-timeline-row-trailing')
  assert.ok(trailing?.textContent === expected.elapsed, `耗时完整显示（${expected.elapsed}），不得省略或截断`)
  assert.ok([...trailing!.querySelectorAll('*')].every((el) => el.classList.contains('tabular-nums')), '耗时区只含等宽数字包裹，不被其他语义挤占')
  // 仅 summary 可省略：title / trailing 既不收缩也不省略号；宿主样式表不得隐藏或封顶耗时与状态
  const titleStyle = getComputedStyle(title!)
  const trailingStyle = getComputedStyle(trailing!)
  const summaryStyle = getComputedStyle(summary!)
  assert.ok(titleStyle.flexShrink === '0', '工具名 flex-shrink: 0')
  assert.ok(titleStyle.textOverflow !== 'ellipsis', '工具名无省略号')
  assert.ok(trailingStyle.flexShrink === '0', '耗时 flex-shrink: 0')
  assert.ok(trailingStyle.whiteSpace === 'nowrap', '耗时不换行')
  assert.ok(summaryStyle.textOverflow === 'ellipsis', '摘要是唯一省略号节点')
  assert.ok(summaryStyle.flexShrink !== '0', '摘要可收缩让出空间')
  // secondary 永不省略 / 裁剪 / 封顶 / 隐藏（桌面 flex:none 完整显示，窄栏整体换到独立行）；行样式表只允许 summary 一条 ellipsis
  const rowCss = readUiRowCss()
  assert.equal((rowCss.match(/text-overflow:\s*ellipsis/g) ?? []).length, 1, '行样式表仅 summary 使用 ellipsis')
  const desktopSecondary = /\n\.helmx-timeline-row-secondary \{([^}]*)\}/.exec(rowCss)?.[1] ?? ''
  assert.match(desktopSecondary, /\s*flex: none;/, '桌面 secondary 不收缩')
  assert.match(desktopSecondary, /white-space: normal;\s*overflow-wrap: anywhere;/, '桌面 secondary 超长 token 在任意位置断行完整显示')
  assert.doesNotMatch(desktopSecondary, /max-width:|overflow:|text-overflow:/, '桌面 secondary 不封顶、不裁剪、不省略')
  assert.doesNotMatch(rowCss, /\.helmx-timeline-row-secondary[^}]*\{[^}]*display:\s*none/, 'secondary 永不隐藏（桌面与窄栏）')
  // hover 反馈由公共行提供（hygiene 要求位于 @media (hover: hover) 内）
  assert.match(rowCss, /@media \(hover: hover\) \{\s*\.helmx-timeline-row :is\(button\.helmx-timeline-row-body, button\.helmx-timeline-row-disclosure\):hover \{\s*background: var\(--bg-hover\);/, '行 hover 高亮')
  assert.match(rowCss, /@media \(hover: hover\) \{[\s\S]*?\.helmx-timeline-row button:hover :is\(\.helmx-timeline-row-chevron, \.helmx-timeline-row-link\) \{ opacity: 1; \}/, 'hover 提升 chevron / link 不透明度')
  // 结果 / 徽标区覆盖全局 .badge 的 max-width 与内 span 省略号，状态 / 进度 / 结果徽标完整可见
  assert.match(rowCss, /\.helmx-timeline-row :is\(\.helmx-timeline-row-badges, \.helmx-timeline-row-secondary, \.helmx-timeline-row-status\) \.badge \{[^}]*max-width: 100%;[^}]*overflow: visible;[^}]*white-space: normal;[^}]*overflow-wrap: anywhere;/, '行内徽标受区域约束、不裁剪、超长 token 在任意位置断行')
  assert.match(rowCss, /\.helmx-timeline-row-secondary, \.helmx-timeline-row-status\) \.badge > span \{\s*min-width: 0;\s*overflow: visible;\s*text-overflow: clip;\s*white-space: normal;\s*overflow-wrap: anywhere;/, '徽标内 span 在行内不省略、超长 token 在任意位置断行')
  // 标题不被 content 的 overflow:hidden 裁掉：标题允许换行且 content 高度随内容增长
  assert.ok(titleStyle.whiteSpace === 'normal', '标题可换行而非截断')
  const hostCss = readHostStyles()
  assert.doesNotMatch(hostCss, /\.helmx-timeline-row-trailing\s*\{[^}]*display:\s*none/, '耗时在任何容器宽度下都不隐藏')
  assert.doesNotMatch(hostCss, /\.helmx-timeline-row-trailing\s*\{[^}]*max-inline-size/, '耗时不受 max-width 封顶')
  assert.doesNotMatch(hostCss, /\.helmx-timeline-row-status\s*\{[^}]*max-inline-size/, '状态徽标不受 max-width 封顶')
  assert.doesNotMatch(hostCss, /\.helmx-timeline-row-title\s*\{[^}]*text-overflow:\s*ellipsis/, '工具名永不由样式表省略')
  // 窄栏堆叠契约：content 扁平化；secondary 完整换到独立行，summary 再下一行且仍是唯一 ellipsis；任何时间线内容都不隐藏
  const narrow = /@container \(max-width: 450px\) \{([\s\S]*?)\n\}\n\n\/\* Touch/.exec(readUiRowCss())?.[1]
  assert.ok(narrow !== undefined, '存在 450px 容器查询堆叠布局')
  assert.match(narrow, /\.helmx-timeline-row-content \{ display: contents; \}/, 'content 扁平化，secondary / summary 可离开首行')
  assert.match(narrow, /\.helmx-timeline-row-secondary \{\s*order: 2;\s*flex: 1 0 100%;/, 'secondary 完整换到独立行')
  assert.match(narrow, /\.helmx-timeline-row-summary \{\s*order: 3;\s*flex: 1 0 100%;/, '摘要独占再下一行并可省略')
  assert.match(narrow, /\.helmx-timeline-row-result \{ order: 1; margin-inline-start: auto; \}/, '结果区留在首行')
  assert.doesNotMatch(narrow, /display:\s*none/, '窄栏不隐藏任何时间线内容（耗时 / 状态 / secondary）')
  assert.match(readUiRowCss(), /@media \(pointer: coarse\) \{[\s\S]*?--timeline-row-action-target: var\(--control-h-md\);/, '触屏动作热区为真实 32px，不靠伪元素')
  // 兄弟按钮：disclosure 与 navigation 永不嵌套
  const buttons = [...row.querySelectorAll('button')]
  for (const a of buttons) for (const b of buttons) assert.ok(a === b || a.contains(b) === false, '禁止嵌套 button')
}

function readUiRowCss(): string {
  return readFileSync(new URL('../../ui/src/primitives/TimelineRow.css', import.meta.url), 'utf8')
}

test('TraceRow 结构回归：普通 bash 行完整显示工具名与耗时，仅摘要可省略，窄栏双层不隐藏耗时', { timeout: 60_000 }, async () => {
  const style = document.createElement('style')
  style.textContent = readHostStyles()
  document.head.appendChild(style)
  const m = createMount()
  try {
    const longCommand = 'cd /root/code/helm && (ls -l /proc/[0-9]*/cwd 2>/dev/null | rg -c helm) && pnpm --filter @helmx/web build && echo done'
    await m.render(rowUi(trace({ toolName: 'bash', status: 'done', durationMs: 1500, input: { command: longCommand }, resultText: 'ok' })))
    assertRowStructure(m.host, { title: 'bash', elapsed: '1.5s', summary: longCommand })
    // 可访问名称保留完整文本：标题 + 摘要 + 耗时均指向真实节点
    const body = m.host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
    const nameParts = (body.getAttribute('aria-labelledby') ?? '').split(' ').map((id) => document.getElementById(id)?.textContent ?? '')
    assert.deepEqual(nameParts, ['bash', longCommand, '1.5s'])
    // 折叠按钮与 IO 面板：点击独立于任何导航，展开后耗时仍完整
    await act(async () => {
      body.click()
    })
    assert.ok(body.getAttribute('aria-expanded') === 'true')
    assert.ok(body.querySelector('.helmx-timeline-row-trailing')?.textContent === '1.5s', '展开后耗时仍完整')
    // 运行中：实时秒表同样落在 result 区，不被省略（2 分钟锚点对渲染毫秒级延迟不敏感）
    resetServerClock()
    await m.render(rowUi(trace({ toolName: 'bash', status: 'running', startedAt: Date.now() - 120_000, input: { command: 'sleep 1' } })))
    assertRowStructure(m.host, { title: 'bash', elapsed: '2m00s', summary: 'sleep 1' })
  } finally {
    m.unmount()
    style.remove()
  }
})

test('TraceRow 结构回归：子代理会话内部工具行与普通行同契约（bash 完整、耗时完整、无嵌套按钮）', { timeout: 60_000 }, async () => {
  const style = document.createElement('style')
  style.textContent = readHostStyles()
  document.head.appendChild(style)
  const m = createMount()
  try {
    // 子代理会话（parentConversationId 非空、ownedBy=helmx）打开后其时间线走同一个 TraceRow；
    // 嵌套在 StepGroup 内部时行结构不变，只是多一层 .trace-group-steps 容器。
    const subagentTool = trace({
      key: 'sub-bash',
      toolName: 'bash',
      status: 'done',
      durationMs: 2340,
      input: { command: 'rg -n "b\.\.\." packages/web/src && echo truncated-name-bug' },
      resultText: 'ok',
    })
    await m.render(
      stepGroupUi(
        [
          { kind: 'thinking', thinking: { key: 'sub-think', text: '子代理先检查截断根因' } },
          { kind: 'tool', tool: subagentTool },
        ],
        false,
      ),
    )
    const groupBtn = m.host.querySelector<HTMLButtonElement>('.trace-group > .helmx-timeline-row-container .helmx-timeline-row button.helmx-timeline-row-body')!
    await act(async () => {
      groupBtn.click()
    })
    const stepsHost = m.host.querySelector<HTMLElement>('.trace-group-steps')!
    assert.ok(stepsHost !== null, '展开步骤组后渲染子代理内部行')
    // 步骤组内含 thinking 行与 bash 行：按工具名定位 bash 行（thinking 行无 result 区）
    const innerRow = [...stepsHost.querySelectorAll<HTMLElement>('.helmx-timeline-row')].find(
      (r) => r.querySelector('.helmx-timeline-row-title')?.textContent === 'bash',
    )!
    assert.ok(innerRow !== undefined, '子代理内部 bash 行存在且工具名完整为 bash（不是 b...）')
    // wrapper 之内是行（四区），展开体是 wrapper 的兄弟，由外层 TraceRow 容器持有
    const wrapper = innerRow.parentElement!
    const traceHost = wrapper.parentElement!
    assertRowStructure(wrapper, { title: 'bash', elapsed: '2.3s', summary: 'rg -n "b\.\.\." packages/web/src && echo truncated-name-bug' })
    // 嵌套行同样按自身容器宽度触发：wrapper 是最近的 inline-size 容器
    assert.equal(getComputedStyle(wrapper).containerType, 'inline-size', '嵌套子代理内部行的 wrapper 也是容器边界')
    assert.ok(innerRow.querySelector('.helmx-timeline-row-actions') === null, '普通工具行无动作区')
    const innerBody = innerRow.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
    assert.ok(innerBody.getAttribute('aria-expanded') === 'false', '子代理内部行默认折叠')
    assert.ok(innerBody.getAttribute('data-outline-card-id') === null, '工具行本身不带大纲锚点（锚点在外层容器）')
    await act(async () => {
      innerBody.click()
    })
    assert.ok(traceHost.querySelector('.trace-expanded-body') !== null, '子代理内部行可展开内置体')
    assert.ok(innerBody.querySelector('.helmx-timeline-row-trailing')?.textContent === '2.3s')
  } finally {
    m.unmount()
    style.remove()
  }
})

test('TraceRow 结构回归：replaceRow 插件行经宿主 disclosure 桥保留 IO 面板、outline 锚点与兄弟按钮，导航不吞折叠', { timeout: 60_000 }, async () => {
  const style = document.createElement('style')
  style.textContent = readHostStyles()
  document.head.appendChild(style)
  seedPluginClientModule('demo:replace-row', 'index.tsx', {
    PluginToolRow: (props: Record<string, unknown>) => {
      // 插件只提供语义内容；disclosure 透传宿主桥，几何完全交给公共行。
      const disclosure = props['disclosure'] as ToolViewProps['disclosure']
      return e(TimelineRow, {
        title: String(props['toolName']),
        icon: 'bot',
        summary: 'worker prompt excerpt',
        status: e(StatusLight, { tone: 'done', label: 'Done' }),
        trailing: '3.21s',
        disclosure,
        navigation: { label: 'Open child conversation #77', onClick: () => {} },
        actions: e(TimelineRowAction, null, e('button', { type: 'button', 'aria-label': 'Copy' }, 'copy')),
      })
    },
  })
  const replaceRowStore = makeTestStore({
    plugins: [{
      id: 'demo:replace-row',
      name: 'Demo ReplaceRow',
      version: '1.0.0',
      enabled: true,
      status: 'active',
      hooks: [],
      actions: [],
      tools: [],
      clientHashes: { 'index.tsx': 'seeded' },
    }],
  })
  const m = createMount()
  try {
    await m.render(
      e(HostStoreProviders, { value: replaceRowStore }, e(TraceRow, {
        tool: trace({
          key: 'sub-1',
          toolName: 'subagent',
          status: 'done',
          durationMs: 3210,
          input: { prompt: 'worker prompt excerpt' },
          toolView: {
            pluginId: 'demo:replace-row',
            spec: { id: 'demo-rr', toolNames: ['subagent'], replaceRow: true, foldable: true, client: { module: 'index.tsx', export: 'PluginToolRow' } },
          },
        }),
        conversationId: 7,
        defaultOpen: false,
      })),
    )
    const row = m.host.querySelector<HTMLElement>('.helmx-timeline-row')!
    assert.ok(row !== null, 'replaceRow=true 时宿主只渲染插件行（无重复默认行）')
    assert.ok(m.host.querySelectorAll('.helmx-timeline-row').length === 1, '仅一行')
    const disclosureBtn = row.querySelector<HTMLButtonElement>('button.helmx-timeline-row-disclosure')
    const navBody = row.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')
    assert.ok(disclosureBtn !== null && navBody !== null, 'disclosure 与 navigation 渲染为两个兄弟按钮')
    assert.ok(disclosureBtn.compareDocumentPosition(navBody) & Node.DOCUMENT_POSITION_FOLLOWING, 'disclosure 在前')
    assert.ok(disclosureBtn.contains(navBody) === false && navBody.contains(disclosureBtn) === false, '禁止嵌套 button')
    assert.ok(disclosureBtn.querySelector('.helmx-timeline-row-leading .helmx-timeline-row-chevron') !== null, 'chevron + 图标在 disclosure 内，几何稳定')
    assert.ok(navBody.querySelector('.helmx-timeline-row-leading') === null, '导航 body 不重复 chevron / 图标')
    assert.ok(navBody.getAttribute('aria-expanded') === null, '导航按钮不声明折叠语义')
    assert.ok(navBody.getAttribute('title') === 'Open child conversation #77', '导航悬停提示说明去哪')
    assert.ok(navBody.querySelector('.helmx-timeline-row-link.lucide-external-link') !== null, 'external-link 固定提示由公共行提供')
    assert.ok(navBody.querySelector('.helmx-timeline-row-trailing')?.textContent === '3.21s', 'replaceRow 行耗时完整')
    assert.ok(navBody.querySelector('.helmx-timeline-row-title')?.textContent === 'subagent', 'replaceRow 行工具名完整')
    const actionBtn = row.querySelector<HTMLButtonElement>('.helmx-timeline-row-actions button')
    assert.ok(actionBtn?.closest('.helmx-timeline-row-action') !== null, '复制动作落在公共 TimelineRowAction 容器内')
    assert.ok(row.querySelector('.helmx-timeline-row-actions .lucide-external-link') === null, '动作区无裸 external-link 图标按钮')
    // 动作区真正统一尺寸：由容器覆盖 height/padding/font-size，icon-only 为方形（不靠 min-*）
    const actionCss = readUiRowCss()
    assert.match(actionCss, /\.helmx-timeline-row-actions :is\(button, a\) \{\s*height: var\(--timeline-row-action-target\);/, '动作容器显式覆盖 height')
    assert.match(actionCss, /\.helmx-timeline-row-actions :is\(button, a\):not\(:has\(> \.btn-label\)\) \{\s*width: var\(--timeline-row-action-target\);/, 'icon-only 动作强制方形')
    assert.ok(getComputedStyle(actionBtn!).height === '22px' && getComputedStyle(actionBtn!).width === '22px', '桌面动作按钮为 22x22 方形')
    // 宿主 disclosure 桥：插件行的 disclosure 打开宿主 IO 面板（ToolIoBody），outline 锚点保留在外层容器
    const controls = disclosureBtn.getAttribute('aria-controls')
    assert.ok(controls !== null && controls.length > 0, 'disclosure 指向宿主 IO 面板')
    const panel = document.getElementById(controls!)
    assert.ok(panel !== null && panel.hasAttribute('hidden'), '折叠态 IO 面板 hidden')
    await act(async () => {
      navBody.click()
    })
    assert.ok(disclosureBtn.getAttribute('aria-expanded') === 'false', '点击导航不触发折叠')
    await act(async () => {
      disclosureBtn.click()
    })
    assert.ok(disclosureBtn.getAttribute('aria-expanded') === 'true', '点击 disclosure 展开 IO 面板')
    assert.ok(panel.hasAttribute('hidden') === false, 'IO 面板显示')
    // foldable=true 的工具行归入 StepGroup 折叠组而非独立大纲条目：外层容器不带大纲锚点（既有契约不变）
    assert.ok(m.host.querySelector('[data-outline-card-id]') === null, 'foldable 工具行不挤占会话大纲条目')
  } finally {
    m.unmount()
    style.remove()
  }
})

test('TraceRow：tool.view 透传 presentationMeta 且不再透传 siblingCalls/structuredOutput（inline 与 replaceRow 行为不变）', { timeout: 60_000 }, async () => {
  const received: Array<Record<string, unknown>> = []
  seedPluginClientModule('demo:toolview', 'index.tsx', {
    ProbeToolView: (props: Record<string, unknown>) => {
      received.push(props)
      const meta = props.presentationMeta as { workerId?: number } | undefined
      return e('div', { className: 'probe-tool-view' }, `worker:${meta?.workerId ?? 'none'}`)
    },
  }, 'hash-tv-1')

  const tvStore = makeTestStore({
    plugins: [{
      id: 'demo:toolview',
      name: 'Demo ToolView',
      version: '1.0.0',
      enabled: true,
      status: 'active',
      hooks: [],
      actions: [],
      tools: [],
      clientHashes: { 'index.tsx': 'hash-tv-1' },
    }],
  })
  const m = createMount()
  try {
    const meta = { workerId: 42 }
    // 1) replaceRow=true: 插件接管整行，收到 presentationMeta，不含 siblingCalls/structuredOutput
    await m.render(e(HostStoreProviders, { value: tvStore }, e(TraceRow, {
      tool: trace({
        key: 'tool:c-tv-1',
        callId: 'c-tv-1',
        toolName: 'dispatch_demo',
        resultText: 'ok',
        presentationMeta: meta,
        toolView: {
          pluginId: 'demo:toolview',
          spec: { id: 'demo-tv', toolNames: ['dispatch_demo'], replaceRow: true, client: { module: 'index.tsx', export: 'ProbeToolView' } },
        },
      }),
      conversationId: 7,
      defaultOpen: false,
    })))
    await waitForCondition(() => m.host.querySelector('.probe-tool-view') !== null)
    assert.ok(m.host.querySelector('.helmx-timeline-row') === null, 'replaceRow=true 由插件渲染自己的 TimelineRow，宿主不再画默认行')
    assert.equal(m.host.querySelector('.probe-tool-view')?.textContent, 'worker:42')
    const lastReplace = received.at(-1)!
    assert.equal(lastReplace.callId, 'c-tv-1')
    assert.equal(lastReplace.conversationId, 7)
    assert.equal(lastReplace.presentationMeta, meta)
    assert.equal('siblingCalls' in lastReplace, false)
    assert.equal('structuredOutput' in lastReplace, false)

    // 2) inline (replaceRow=false): 保留公共行与 .trace-toolview，展开原始数据可见 presentationMeta
    received.length = 0
    await m.render(e(HostStoreProviders, { value: tvStore }, e(TraceRow, {
      tool: trace({
        key: 'tool:c-tv-2',
        callId: 'c-tv-2',
        toolName: 'dispatch_demo',
        resultText: 'inline-ok',
        presentationMeta: meta,
        toolView: {
          pluginId: 'demo:toolview',
          spec: { id: 'demo-tv-inline', toolNames: ['dispatch_demo'], client: { module: 'index.tsx', export: 'ProbeToolView' } },
        },
      }),
      conversationId: 7,
      defaultOpen: false,
    })))
    await waitForCondition(() => m.host.querySelector('.trace-toolview .probe-tool-view') !== null)
    assert.ok(m.host.querySelector('.helmx-timeline-row') !== null, 'inline 模式保留公共行')
    const lastInline = received.at(-1)!
    assert.equal(lastInline.presentationMeta, meta)
    assert.equal('siblingCalls' in lastInline, false)
    assert.equal('structuredOutput' in lastInline, false)
  } finally {
    m.unmount()
    resetPluginClientCache()
  }
})

test('ConversationTimeline 端到端装配：toolResult.details 透传至 ToolViewProps.presentationMeta，并通过 TimelineToolCallsContext 按 toolName 分片供给 useTimelineToolCalls（无关工具更新零通知）', { timeout: 60_000 }, async () => {
  resetPluginClientCache()
  const receivedProps = new Map<string, Record<string, unknown>>()
  const observedShards = new Map<string, ReadonlyArray<{ callId: string; status: string; presentationMeta?: Readonly<Record<string, unknown>> }>>()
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
    const meta = props['presentationMeta'] as { execution?: { conversationId?: number; executionId?: string } } | undefined
    const target = meta?.execution?.conversationId !== undefined
      ? `conv:${meta.execution.conversationId}`
      : meta?.execution?.executionId !== undefined
        ? `ext:${meta.execution.executionId}`
        : 'none'
    return e(
      'div',
      { className: 'subagent-probe' },
      `${callId}|${target}|`,
      e(SubagentShardObserver, { callId }),
    )
  }
  seedPluginClientModule('demo:workflow-probe', 'index.tsx', { SubagentProbe }, 'h-tl-1')

  const baseConv = {
    id: 1,
    title: '主会话',
    profileId: 'assistant',
    tags: [],
    cwd: '/repo',
    model: 'faux/m1',
    thinkingLevel: '',
    status: 'idle' as const,
    stateChangeSeq: 1,
    completionSeq: 0,
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    createdAt: 1,
    updatedAt: 1,
  }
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
  const plugins = [
    {
      id: 'demo:workflow-probe',
      name: 'Workflow Probe',
      enabled: true,
      status: 'active' as const,
      hooks: [],
      actions: [],
      tools: [],
      clientHashes: { 'index.tsx': 'h-tl-1' },
    },
  ]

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
            { type: 'toolCall', id: 'ext_1', name: 'subagent', arguments: { prompt: '外部首轮', agentType: 'herdr:codex' } },
          ],
        },
      ],
    },
    {
      id: '3',
      kind: 'pi.tool-result',
      model: [{ role: 'toolResult', toolCallId: 'sub_1', toolName: 'subagent', content: [{ type: 'text', text: '首轮完成' }], details: metaNative, isError: false }],
    },
    {
      id: '4',
      kind: 'pi.tool-result',
      model: [{ role: 'toolResult', toolCallId: 'ext_1', toolName: 'subagent', content: [{ type: 'text', text: '外部首轮完成' }], details: metaExternal, isError: false }],
    },
  ]

  const noopEdit = () => {}
  const makeTimelineStore = (entries: ConversationEntry[], live?: ConversationLive) =>
    makeTestStore({
      conversations: [baseConv],
      conversationDetails: {
        1: { ...baseConv, entries },
      },
      conversationLives: live !== undefined ? { 1: live } : {},
      plugins,
      uiContributions,
    })

  const m = createMount()
  try {
    await m.render(
      e(
        HostStoreProviders,
        { value: makeTimelineStore(initialEntries) },
        e(ConversationTimeline, { conversation: baseConv, detailEntries: initialEntries, onRequestEdit: noopEdit }),
      ),
    )
    await waitForCondition(() => m.host.querySelectorAll('.subagent-probe').length === 2)

    // 1) m.details flows directly into ToolViewProps.presentationMeta; legacy channels absent.
    const propsSub1 = receivedProps.get('sub_1')!
    const propsExt1 = receivedProps.get('ext_1')!
    assert.deepEqual(propsSub1['presentationMeta'], metaNative)
    assert.deepEqual(propsExt1['presentationMeta'], metaExternal)
    assert.equal('structuredOutput' in propsSub1, false)
    assert.equal('siblingCalls' in propsSub1, false)

    // 2) useTimelineToolCalls('subagent') receives the real chronological shard via TimelineToolCallsContext.Provider.
    const initialShard = observedShards.get('sub_1')!
    assert.deepEqual(initialShard.map((c) => c.callId), ['sub_1', 'ext_1'])
    assert.deepEqual(initialShard[0]?.presentationMeta, metaNative)
    assert.deepEqual(initialShard[1]?.presentationMeta, metaExternal)
    assert.equal(observedShards.get('ext_1'), initialShard, '同分片订阅者共享冻结数组引用')
    const rendersBeforeBash = shardRenders.get('sub_1')!

    // 3) Adding unrelated tool calls (bash) + live streaming text preserves subagent shard reference and triggers zero observer re-renders.
    const entriesWithBash: ConversationEntry[] = [
      ...initialEntries,
      {
        id: '5',
        kind: 'pi.assistant',
        model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'bash_1', name: 'bash', arguments: { command: 'ls' } }] }],
      },
      {
        id: '6',
        kind: 'pi.tool-result',
        model: [{ role: 'toolResult', toolCallId: 'bash_1', toolName: 'bash', content: [{ type: 'text', text: 'ok' }], details: { exitCode: 0 }, isError: false }],
      },
    ]
    const liveWithRead: ConversationLive = {
      conversationId: 1,
      updatedAt: 200,
      text: '正在继续处理…',
      tools: [{ callId: 'read_live', toolName: 'read', status: 'running', input: { path: 'a.ts' } }],
    }
    await m.render(
      e(
        HostStoreProviders,
        { value: makeTimelineStore(entriesWithBash, liveWithRead) },
        e(ConversationTimeline, {
          conversation: { ...baseConv, status: 'working' },
          detailEntries: entriesWithBash,
          live: liveWithRead,
          onRequestEdit: noopEdit,
        }),
      ),
    )
    await waitForCondition(() => m.host.textContent?.includes('正在继续处理…') === true)
    assert.equal(observedShards.get('sub_1'), initialShard, '新增无关工具与流式文本后 subagent 分片引用保持不变')
    assert.equal(shardRenders.get('sub_1'), rendersBeforeBash, '无关工具与流式文本更新不得触发 subagent 分片订阅者重渲染')

    // 4) Adding a resume subagent call updates the 'subagent' shard immediately so prior cards see the continuation.
    const entriesWithResume: ConversationEntry[] = [
      ...entriesWithBash,
      {
        id: '7',
        kind: 'pi.assistant',
        model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'sub_2', name: 'subagent', arguments: { resume: 42, prompt: '续接' } }] }],
      },
    ]
    await m.render(
      e(
        HostStoreProviders,
        { value: makeTimelineStore(entriesWithResume) },
        e(ConversationTimeline, { conversation: baseConv, detailEntries: entriesWithResume, onRequestEdit: noopEdit }),
      ),
    )
    await waitForCondition(() => m.host.querySelectorAll('.subagent-probe').length === 3)
    const updatedShard = observedShards.get('sub_1')!
    assert.notEqual(updatedShard, initialShard)
    assert.deepEqual(updatedShard.map((c) => c.callId), ['sub_1', 'ext_1', 'sub_2'])
    assert.equal(updatedShard[0], initialShard[0], '未变更前缀元素保留引用')
    assert.equal(m.host.querySelector('[data-call-id="sub_1"]')?.getAttribute('data-latest'), 'false')
    assert.equal(m.host.querySelector('[data-call-id="sub_2"]')?.getAttribute('data-latest'), 'true')
  } finally {
    m.unmount()
    resetPluginClientCache()
  }
})

test('TraceRow：replaceRow=true 经 props.disclosure 把宿主 IO 面板接入公共行，保留插件跳转并展示完整入参/输出/截断与原始数据', { timeout: 60_000 }, async () => {
  resetPluginClientCache()
  let cardClicks = 0
  seedPluginClientModule('demo:cards', 'index.tsx', {
    CardRow: (props: Record<string, unknown>) =>
      e(
        'div',
        { className: 'demo-card-row' },
        e('button', {
          type: 'button',
          className: 'demo-card-nav',
          onClick: () => {
            cardClicks += 1
          },
        }, `card:${String(props['toolName'])}`),
        props['disclosure'] !== undefined
          ? e('button', {
              type: 'button',
              className: 'demo-card-disclosure',
              'aria-expanded': String((props['disclosure'] as { open: boolean }).open),
              'aria-controls': String((props['disclosure'] as { controls: string }).controls),
              onClick: (props['disclosure'] as { onToggle: () => void }).onToggle,
            }, 'io')
          : null,
      ),
  }, 'hash-io-1')

  const makeCardStore = (locale: 'en' | 'zh-CN' = 'en') =>
    makeTestStore({
      locale,
      plugins: [{
        id: 'demo:cards',
        name: 'Demo Cards',
        version: '1.0.0',
        enabled: true,
        status: 'active',
        hooks: [],
        actions: [],
        tools: [],
        clientHashes: { 'index.tsx': 'hash-io-1' },
      }],
    })

  const m = createMount()
  try {
    // 1) Swarm / workflow / subagent 形态的 replaceRow=true 卡片：点击卡片本身仍触发插件主操作，点击右侧 I/O 开关展开完整输入与输出
    await m.render(
      e(
        HostStoreProviders,
        { value: makeCardStore('en') },
        e(TraceRow, {
          tool: trace({
            key: 'tool:sw-1',
            callId: 'sw-1',
            toolName: 'swarm_dispatch_worker',
            input: {
              name: 'author',
              prompt: 'Line 1: audit auth\nLine 2: run tests',
            },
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
    )
    await waitForCondition(() => m.host.querySelector('.demo-card-row') !== null)
    assert.ok(m.host.querySelector('.trace-block') === null, 'replaceRow=true 不再由宿主拼装 trace-block 两盒行壳')
    assert.ok(m.host.querySelector('.helmx-timeline-row') === null, '插件未使用 TimelineRow 时宿主不补画默认行')

    const toggle = m.host.querySelector<HTMLButtonElement>('.demo-card-disclosure')
    assert.ok(toggle !== null, '宿主经 props.disclosure 把 IO 折叠交给插件行')
    assert.equal(toggle!.getAttribute('aria-expanded'), 'false')
    const panelId = toggle.getAttribute('aria-controls')
    assert.ok(panelId !== null && panelId !== '')
    const panel = document.getElementById(panelId)
    assert.ok(panel !== null && panel.hidden === true, '折叠态 aria-controls 指向真实隐藏面板')
    const disclosureProps = m.host.querySelector('.demo-card-row')
    assert.ok(disclosureProps !== null)

    // 点击卡片本身不触发展开，保留插件跳转语义
    await act(async () => {
      m.host.querySelector<HTMLButtonElement>('.demo-card-nav')!.click()
    })
    assert.equal(cardClicks, 1)
    assert.equal(toggle.getAttribute('aria-expanded'), 'false')

    // 点击 I/O 开关展开：可见 KV 多行入参、输出、截断全文提示、产物入口与原始数据
    await act(async () => {
      toggle!.click()
    })
    assert.equal(toggle!.getAttribute('aria-expanded'), 'true')
    assert.equal(panel.hidden, false)
    assert.ok(panel.querySelector('.trace-kv') !== null, '入参以可读键值形态展示')
    assert.match(panel.textContent ?? '', /Line 1: audit auth\nLine 2: run tests/, '多行入参按真实换行展示')
    assert.match(panel.textContent ?? '', /Dispatched @author \(#51\), brief=#1\./, '输出完整可见')
    assert.match(panel.textContent ?? '', /Load more preview/, '服务端截断且含产物引用时提示加载更多预览')
    assert.doesNotMatch(panel.textContent ?? '', /#art_sw_1/, '按钮文案不再内嵌原始产物 ID')
    const artifactBtn = [...panel.querySelectorAll('button')].find((b) => b.textContent === 'Open full artifact') as HTMLButtonElement | undefined
    assert.ok(artifactBtn !== undefined, 'Spill 产物入口保留')
    assert.equal(artifactBtn!.title, 'art_sw_1')
    assert.equal(artifactBtn!.classList.contains('btn-inline'), true)
    const copyOut = [...panel.querySelectorAll('button')].find((b) => b.textContent?.includes('Copy output')) as HTMLButtonElement | undefined
    assert.ok(copyOut !== undefined && copyOut.disabled === true, '截断态输出复制受门禁保护')

    const rawBtn = panel.querySelector<HTMLButtonElement>('.trace-raw .btn-inline')
    assert.ok(rawBtn !== null)
    await act(async () => {
      rawBtn.click()
    })
    assert.match(panel.textContent ?? '', /"workerConversationId": 51/, '原始数据保留结构化 presentationMeta')

    // 再次点击收起
    await act(async () => {
      toggle!.click()
    })
    assert.equal(toggle!.getAttribute('aria-expanded'), 'false')
    assert.equal(panel.hidden, true)

    // 2) 插件 replaceRow=true 接管 bash 且运行中无输出时：不越权渲染宿主 BashToolBody，也不呈现空白，且支持 zh-CN 文案
    await m.render(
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
    const zhToggle = m.host.querySelector<HTMLButtonElement>('.demo-card-disclosure')!
    assert.ok(zhToggle !== null)
    await act(async () => {
      if (zhToggle.getAttribute('aria-expanded') === 'false') zhToggle.click()
    })
    assert.ok(m.host.querySelector('.trace-cmd-head') === null, '不越权渲染宿主专属 BashToolBody')
    assert.ok(m.host.querySelector('.trace-kv') !== null, '使用通用键值入参视图')
    assert.match(m.host.textContent ?? '', /执行中，暂无输出。/, '运行中无输出如实提示，不留空白')
  } finally {
    m.unmount()
    resetPluginClientCache()
  }
})
