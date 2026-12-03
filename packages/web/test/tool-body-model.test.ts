/**
 * 工具展开体数据层测试：
 * 1. head/tail 行切片（write/read 预览与 bash 尾部折叠的计数契约）；
 * 2. inputKvEntries 键值归一（短值内联、多行/长串/嵌套值块状、字符串入参）；
 * 3. write/read/bash 展示数据提取（字段只做类型收窄，缺失即 undefined；
 *    read spill 不做源码高亮、write 不伪造新建/覆盖判断）；
 * 4. toolRowStats 单行统计：edit 已应用/待执行、write 行数、插件接管不给统计；
 * 5. summarizeStepGroup 折叠步骤组统计：思考/工具计数、错误与运行中计数、模型响应耗时（modelDurationMs）
 *    与工具执行耗时（toolDurationMs）两个分别标注的累计口径（互不混入、非法值剔除）。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  asRecord,
  bashBodyData,
  headLines,
  inputKvEntries,
  isSyntheticBashEmptyExitText,
  prettyJson,
  readBodyData,
  summarizeStepGroup,
  tailLines,
  toolRowStats,
  writeBodyData,
} from '../src/conversation/tool-body-model.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import type { FoldableStep, ThinkingTrace, ToolTrace } from '../src/conversation/timeline-model.js'

const enT = createWebTranslator('en')

function trace(overrides: Partial<ToolTrace> = {}): ToolTrace {
  return { key: 't', toolName: 'bash', status: 'done', isError: false, ...overrides }
}

// ---------------------------------------------------------------------------
// 行切片
// ---------------------------------------------------------------------------

test('headLines：保留前 N 行并给出总行数与剩余行数', { timeout: 60_000 }, () => {
  const slice = headLines('l1\nl2\nl3\nl4', 2)
  assert.equal(slice.visible, 'l1\nl2')
  assert.equal(slice.totalLines, 4)
  assert.equal(slice.hiddenLines, 2)
  const all = headLines('l1\nl2', 12)
  assert.equal(all.hiddenLines, 0)
  assert.equal(all.visible, 'l1\nl2')
})

test('tailLines：保留最后 N 行并给出被折叠的前置行数', { timeout: 60_000 }, () => {
  const slice = tailLines('l1\nl2\nl3\nl4', 2)
  assert.equal(slice.visible, 'l3\nl4')
  assert.equal(slice.hiddenLines, 2)
  const all = tailLines('l1', 8)
  assert.equal(all.hiddenLines, 0)
})

// ---------------------------------------------------------------------------
// 键值归一
// ---------------------------------------------------------------------------

test('inputKvEntries：短单行值内联，多行/长串/嵌套值块状', { timeout: 60_000 }, () => {
  const entries = inputKvEntries({
    path: '/a.ts',
    note: 'line1\nline2',
    long: 'x'.repeat(200),
    opts: { a: 1 },
  })
  assert.equal(entries.length, 4)
  assert.deepEqual(entries[0], { key: 'path', value: '/a.ts', block: false })
  assert.equal(entries[1]!.block, true)
  assert.equal(entries[2]!.block, true)
  assert.equal(entries[3]!.block, true)
  assert.equal(entries[3]!.value, '{\n  "a": 1\n}')
  // 字符串入参与空入参
  assert.deepEqual(inputKvEntries('raw'), [{ key: 'input', value: 'raw', block: false }])
  assert.deepEqual(inputKvEntries(undefined), [])
  assert.equal(asRecord('x'), undefined)
})

test('prettyJson：异常输入不抛出', { timeout: 60_000 }, () => {
  assert.equal(prettyJson({ a: 1 }), '{\n  "a": 1\n}')
  const cyclic: Record<string, unknown> = {}
  cyclic.self = cyclic
  assert.doesNotThrow(() => prettyJson(cyclic))
})

// ---------------------------------------------------------------------------
// write / read / bash 数据提取
// ---------------------------------------------------------------------------

test('writeBodyData：路径语言与行数来自入参；bytesWritten 仅在成功时取用', { timeout: 60_000 }, () => {
  const input = { path: '/tmp/src/foo.ts', content: 'a\nb\nc' }
  const meta = { path: '/tmp/src/foo.ts', nodeId: 'local', bytesWritten: 10 }
  const done = writeBodyData(trace({ toolName: 'write', input, presentationMeta: meta }))
  assert.equal(done.path, '/tmp/src/foo.ts')
  assert.equal(done.language, 'typescript')
  assert.equal(done.lineCount, 3)
  assert.equal(done.bytesWritten, 10)
  // 失败/运行中不宣称已写字节
  assert.equal(
    writeBodyData(trace({ toolName: 'write', input, status: 'error', isError: true, presentationMeta: meta })).bytesWritten,
    undefined,
  )
  assert.equal(writeBodyData(trace({ toolName: 'write', input, status: 'running' })).bytesWritten, undefined)
  // 缺 content：不编造
  const missing = writeBodyData(trace({ toolName: 'write', input: { path: '/x' } }))
  assert.equal(missing.content, undefined)
  assert.equal(missing.lineCount, undefined)
})

test('readBodyData：正文始终来自 resultText（不消费 presentationMeta.content），路径优先 presentationMeta.path；spill 标记不做源码高亮', { timeout: 60_000 }, () => {
  const normal = readBodyData(
    trace({
      toolName: 'read',
      input: { path: 'src/x.txt' },
      resultText: 'print(1)',
      presentationMeta: { path: '/abs/src/x.py', nodeId: 'local', content: '不应被读取的 details.content' },
    }),
  )
  assert.equal(normal.content, 'print(1)')
  assert.equal(normal.language, 'python')
  assert.equal(normal.isSpill, false)

  // 无 resultText 时即使 presentationMeta 存在 content 也不采用
  const metaOnly = readBodyData(
    trace({
      toolName: 'read',
      input: { path: 'src/x.py' },
      presentationMeta: { path: '/abs/src/x.py', nodeId: 'local', content: 'dead-channel' },
    }),
  )
  assert.equal(metaOnly.content, undefined)
  assert.equal(metaOnly.language, 'python')

  const spilled = readBodyData(
    trace({
      toolName: 'read',
      input: { path: 'big.txt' },
      resultText: 'head…\n[Artifact] id=abc path=x（调用工具 read_artifact 获取全文）',
      artifactRef: 'abc',
    }),
  )
  assert.ok(spilled.content !== undefined && spilled.content.includes('[Artifact]'))
  assert.equal(spilled.isSpill, true)
  // 无 presentationMeta 时从 input.path 推断语言
  const fallback = readBodyData(trace({ toolName: 'read', input: { path: 'a.md' }, resultText: '# t' }))
  assert.equal(fallback.content, '# t')
  assert.equal(fallback.language, 'markdown')

  const img = readBodyData(
    trace({
      toolName: 'read',
      input: { path: 'pic.png' },
      resultText: '[image: image/png]',
      presentationMeta: { path: '/abs/pic.png', nodeId: 'local', mimeType: 'image/png' },
    }),
  )
  assert.equal(img.mimeType, 'image/png')
  assert.equal(img.imageUnsupportedByModel, undefined)

  const unsupported = readBodyData(
    trace({
      toolName: 'read',
      input: { path: 'pic.png' },
      resultText: '[image omitted]',
      presentationMeta: {
        path: '/abs/pic.png',
        nodeId: 'local',
        mimeType: 'image/png',
        imageUnsupportedByModel: 'text-only-model',
      },
    }),
  )
  assert.equal(unsupported.imageUnsupportedByModel, 'text-only-model')
})

test('bashBodyData：命令来自入参；exitCode/timedOut 仅类型收窄', { timeout: 60_000 }, () => {
  const data = bashBodyData(
    trace({
      input: { command: 'ls -la' },
      presentationMeta: { ok: false, exitCode: 2, timedOut: false },
    }),
  )
  assert.equal(data.command, 'ls -la')
  assert.equal(data.exitCode, 2)
  assert.equal(data.timedOut, false)
  const timedOut = bashBodyData(trace({ presentationMeta: { ok: false, exitCode: null, timedOut: true } }))
  assert.equal(timedOut.exitCode, null)
  assert.equal(timedOut.timedOut, true)
  const none = bashBodyData(trace({}))
  assert.equal(none.command, undefined)
  assert.equal(none.exitCode, undefined)
})

test('bashBodyData：非零退出且 resultText 为合成空输出标记时过滤为 undefined，真实输出与其它退出码保留', { timeout: 60_000 }, () => {
  assert.equal(isSyntheticBashEmptyExitText('[exit code 7 (no output)]', 7), true)
  assert.equal(isSyntheticBashEmptyExitText('[exit code 0 (no output)]', 0), false)
  assert.equal(isSyntheticBashEmptyExitText('[exit code 7 (no output)]', null), false)
  assert.equal(isSyntheticBashEmptyExitText('[exit code 7 (no output)]\n', 7), false)

  const filtered = bashBodyData(
    trace({
      status: 'error',
      isError: true,
      input: { command: 'exit 7' },
      resultText: '[exit code 7 (no output)]',
      presentationMeta: { ok: false, exitCode: 7, timedOut: false },
    }),
  )
  assert.equal(filtered.exitCode, 7)
  assert.equal(filtered.output, undefined)

  const mismatch = bashBodyData(
    trace({
      status: 'error',
      isError: true,
      input: { command: 'echo "[exit code 2 (no output)]"; exit 7' },
      resultText: '[exit code 2 (no output)]',
      presentationMeta: { ok: false, exitCode: 7, timedOut: false },
    }),
  )
  assert.equal(mismatch.output, '[exit code 2 (no output)]')

  const realOutput = bashBodyData(
    trace({
      status: 'error',
      isError: true,
      input: { command: 'echo err >&2; exit 7' },
      resultText: 'err\n',
      presentationMeta: { ok: false, exitCode: 7, timedOut: false },
    }),
  )
  assert.equal(realOutput.output, 'err\n')
})

// ---------------------------------------------------------------------------
// 单行统计
// ---------------------------------------------------------------------------

function validEditMeta(): Record<string, unknown> {
  return {
    path: '/abs/x.ts',
    nodeId: 'local',
    replaced: true,
    diff: {
      rows: [
        { kind: 'context', oldLine: 1, newLine: 1, text: 'a' },
        { kind: 'remove', oldLine: 2, text: 'b' },
        { kind: 'add', newLine: 2, text: 'c' },
        { kind: 'add', newLine: 3, text: 'd' },
      ],
      addedLines: 2,
      removedLines: 1,
      firstChangedLine: 2,
      truncated: false,
    },
  }
}

test('toolRowStats：edit 完成且元数据合法才报 +N −N（已应用语义）', { timeout: 60_000 }, () => {
  const stats = toolRowStats(trace({ toolName: 'edit', presentationMeta: validEditMeta() }), enT)
  assert.deepEqual(
    { add: stats?.addCount, remove: stats?.removeCount },
    { add: 2, remove: 1 },
  )
  assert.match(stats?.title ?? '', /Applied/)
  // 元数据非法：不给统计（不伪称已应用差异）
  assert.equal(toolRowStats(trace({ toolName: 'edit', presentationMeta: { path: '/a', replaced: true } }), enT), undefined)
})

test('toolRowStats：edit 运行中报待执行片段统计，标题明示未应用', { timeout: 60_000 }, () => {
  const stats = toolRowStats(
    trace({
      toolName: 'edit',
      status: 'running',
      input: { path: '/a.ts', oldText: 'x = 1', newText: 'x = 2' },
    }),
    enT,
  )
  assert.equal(stats?.addCount, 1)
  assert.equal(stats?.removeCount, 1)
  assert.match(stats?.title ?? '', /Pending/)
  // 运行中缺入参不给统计
  assert.equal(toolRowStats(trace({ toolName: 'edit', status: 'running' }), enT), undefined)
  // 失败/未知不给统计
  assert.equal(
    toolRowStats(trace({ toolName: 'edit', status: 'error', isError: true, input: { oldText: 'a', newText: 'b' } }), enT),
    undefined,
  )
})

test('toolRowStats：write 报内容行数；插件 tool.view 接管不给宿主统计', { timeout: 60_000 }, () => {
  const stats = toolRowStats(trace({ toolName: 'write', input: { path: '/a', content: 'a\nb\nc' } }), enT)
  assert.equal(stats?.text, '3 lines')
  assert.equal(toolRowStats(trace({ toolName: 'write', input: { path: '/a' } }), enT), undefined)
  assert.equal(
    toolRowStats(
      trace({
        toolName: 'subagent',
        toolView: { pluginId: 'builtin:workflow', spec: { id: 'subagent-view', toolNames: ['subagent'] } },
      }),
      enT,
    ),
    undefined,
  )
  assert.equal(toolRowStats(trace({ toolName: 'bash', input: { command: 'ls' } }), enT), undefined)
})

// ---------------------------------------------------------------------------
// 步骤组聚合摘要
// ---------------------------------------------------------------------------

function thinkingStep(key: string, thinking: Partial<ThinkingTrace> = {}): FoldableStep {
  return { kind: 'thinking', thinking: { key, text: '思路', ...thinking } }
}

function toolStep(overrides: Partial<ToolTrace> = {}): FoldableStep {
  return { kind: 'tool', tool: trace(overrides) }
}

test('summarizeStepGroup：混合思考与工具计数、isError/status=error 去重统计与正耗时累加', { timeout: 60_000 }, () => {
  const summary = summarizeStepGroup([
    thinkingStep('th1'),
    toolStep({ key: 't1', toolName: 'read', status: 'done', durationMs: 120 }),
    // isError 与 status='error' 仅任一为真或同时为真都只计 1 次失败
    toolStep({ key: 't2', toolName: 'bash', status: 'done', isError: true, durationMs: 380 }),
    toolStep({ key: 't3', toolName: 'edit', status: 'error', isError: false, durationMs: 500 }),
    toolStep({ key: 't4', toolName: 'write', status: 'error', isError: true }),
    toolStep({ key: 't5', toolName: 'bash', status: 'running' }),
  ])

  assert.deepEqual(summary, {
    stepCount: 6,
    thinkingCount: 1,
    toolCount: 5,
    errorCount: 3,
    runningCount: 1,
    toolDurationMs: 1000,
  })
})

test('summarizeStepGroup：0 / 负值 / 非有限 / 缺失 durationMs 不计入，总和为 0 时省略 toolDurationMs', { timeout: 60_000 }, () => {
  const noValidDuration = summarizeStepGroup([
    thinkingStep('th1'),
    toolStep({ key: 't1', status: 'done', durationMs: 0 }),
    toolStep({ key: 't2', status: 'done', durationMs: -50 }),
    toolStep({ key: 't3', status: 'done', durationMs: Number.NaN }),
    toolStep({ key: 't4', status: 'done', durationMs: Number.POSITIVE_INFINITY }),
    toolStep({ key: 't5', status: 'unknown' }),
  ])
  assert.deepEqual(noValidDuration, {
    stepCount: 6,
    thinkingCount: 1,
    toolCount: 5,
    errorCount: 0,
    runningCount: 0,
  })
  assert.equal('toolDurationMs' in noValidDuration, false)
  assert.equal('modelDurationMs' in noValidDuration, false)

  // 无效耗时与有效正耗时混排时仅累加有效正数
  const partialDuration = summarizeStepGroup([
    toolStep({ key: 't1', status: 'done', durationMs: 0 }),
    toolStep({ key: 't2', status: 'done', durationMs: Number.NaN }),
    toolStep({ key: 't3', status: 'done', durationMs: 250 }),
    toolStep({ key: 't4', status: 'done', durationMs: 150 }),
  ])
  assert.equal(partialDuration.toolDurationMs, 400)

  // 空步骤列表返回全 0 且无 toolDurationMs
  assert.deepEqual(summarizeStepGroup([]), {
    stepCount: 0,
    thinkingCount: 0,
    toolCount: 0,
    errorCount: 0,
    runningCount: 0,
  })
})

test('summarizeStepGroup：思考块携带的合规模型响应耗时单独累计为 modelDurationMs，与工具累计互不混入', { timeout: 60_000 }, () => {
  const summary = summarizeStepGroup([
    thinkingStep('th1', { responseDurationMs: 3200 }),
    thinkingStep('th2', { responseDurationMs: 1800 }),
    toolStep({ key: 't1', status: 'done', durationMs: 500 }),
    toolStep({ key: 't2', status: 'done', durationMs: 700 }),
  ])
  assert.equal(summary.modelDurationMs, 5000)
  assert.equal(summary.toolDurationMs, 1200)
})

test('summarizeStepGroup：0 / 负值 / 非有限 / 缺失的模型响应耗时不计入，总和为 0 时省略 modelDurationMs', { timeout: 60_000 }, () => {
  const none = summarizeStepGroup([
    thinkingStep('th1'),
    thinkingStep('th2', { responseDurationMs: 0 }),
    thinkingStep('th3', { responseDurationMs: -100 }),
    thinkingStep('th4', { responseDurationMs: Number.NaN }),
    thinkingStep('th5', { responseDurationMs: Number.POSITIVE_INFINITY }),
    toolStep({ key: 't1', status: 'done', durationMs: 400 }),
  ])
  assert.equal('modelDurationMs' in none, false)
  assert.equal(none.toolDurationMs, 400)

  // 仅混入一个非法值不影响其余合法值的累计
  const partial = summarizeStepGroup([
    thinkingStep('th1', { responseDurationMs: 1000 }),
    thinkingStep('th2', { responseDurationMs: Number.NaN }),
    thinkingStep('th3', { responseDurationMs: 600 }),
  ])
  assert.equal(partial.modelDurationMs, 1600)
  assert.equal('toolDurationMs' in partial, false)
})

test('summarizeStepGroup：按 endedAt 与 durationMs 计算并行工具精确区间并集 toolWallDurationMs，无时间戳混入时不伪造', { timeout: 60_000 }, () => {
  // 1. 4 个并发工具同时跑 10s（区间高度重叠）：累计 40s，墙钟并集 10s
  const parallel = summarizeStepGroup([
    toolStep({ key: 't1', status: 'done', endedAt: 100_000, durationMs: 10_000 }),
    toolStep({ key: 't2', status: 'done', endedAt: 100_200, durationMs: 10_000 }),
    toolStep({ key: 't3', status: 'done', endedAt: 99_900, durationMs: 9_800 }),
    toolStep({ key: 't4', status: 'done', endedAt: 100_100, durationMs: 9_900 }),
  ])
  // 最早起点 90_000 (100_000 - 10_000)，最晚终点 100_200 -> 并集 10_200ms
  assert.equal(parallel.toolDurationMs, 39_700)
  assert.equal(parallel.toolWallDurationMs, 10_200)

  // 2. 两段互不重叠的串行工具（中间间隔 5s）：并集恰好等于之和 3_000ms
  const sequential = summarizeStepGroup([
    toolStep({ key: 's1', status: 'done', endedAt: 20_000, durationMs: 1_000 }),
    toolStep({ key: 's2', status: 'done', endedAt: 27_000, durationMs: 2_000 }),
  ])
  assert.equal(sequential.toolDurationMs, 3_000)
  assert.equal(sequential.toolWallDurationMs, 3_000)

  // 3. 混入一个缺少 endedAt 的正耗时旧结果时，省略 toolWallDurationMs，保留累计 toolDurationMs
  const mixed = summarizeStepGroup([
    toolStep({ key: 'm1', status: 'done', endedAt: 50_000, durationMs: 3_000 }),
    toolStep({ key: 'm2', status: 'done', durationMs: 2_000 }),
  ])
  assert.equal(mixed.toolDurationMs, 5_000)
  assert.equal('toolWallDurationMs' in mixed, false)
})
