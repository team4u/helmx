import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  asRecord, bashBodyData, formatToolJson, headLines, inputKvEntries, isSyntheticBashEmptyExitText,
  prettyJson, readBodyData, summarizeStepGroup, tailLines, toolRowStats, writeBodyData,
} from '../src/conversation/tool-body-model.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import type { FoldableStep, ThinkingTrace, ToolTrace } from '../src/conversation/timeline-model.js'

const enT = createWebTranslator('en')
const trace = (overrides: Partial<ToolTrace> = {}): ToolTrace => ({ key: 't', toolName: 'bash', status: 'done', isError: false, ...overrides })
const thinkingStep = (key: string, thinking: Partial<ThinkingTrace> = {}): FoldableStep => ({ kind: 'thinking', thinking: { key, text: '思路', ...thinking } })
const toolStep = (overrides: Partial<ToolTrace> = {}): FoldableStep => ({ kind: 'tool', tool: trace(overrides) })

test('完整 JSON 缩进时保留数字原文、重复键和转义，片段与大文本保持原样', () => {
  const original = String.raw`{"id":12345678901234567890,"a":[{},"\n{,}",true],"id":2}`
  assert.equal(formatToolJson(original), String.raw`{
  "id": 12345678901234567890,
  "a": [
    {},
    "\n{,}",
    true
  ],
  "id": 2
}`)
  for (const text of ['{"a":', '{ok}', '```json\n{}\n```', '"text"', '['.repeat(25) + ']'.repeat(25), '{"a":"' + 'x'.repeat(64 * 1024) + '"}']) {
    assert.equal(formatToolJson(text), undefined)
  }
})

test('行切片、键值归一、prettyJson 与 write/read/bash 数据提取', () => {
  assert.deepEqual(headLines('l1\nl2\nl3\nl4', 2), { visible: 'l1\nl2', totalLines: 4, hiddenLines: 2 })
  assert.ok(headLines('l1\nl2', 12).hiddenLines === 0 && headLines('l1\nl2', 12).visible === 'l1\nl2')
  assert.ok(tailLines('l1\nl2\nl3\nl4', 2).visible === 'l3\nl4' && tailLines('l1\nl2\nl3\nl4', 2).hiddenLines === 2 && tailLines('l1', 8).hiddenLines === 0)

  const entries = inputKvEntries({ path: '/a.ts', note: 'line1\nline2', long: 'x'.repeat(200), opts: { a: 1 } })
  assert.equal(entries.length, 4)
  assert.deepEqual(entries, [
    { key: 'path', value: '/a.ts', format: 'text' },
    { key: 'note', value: 'line1\nline2', format: 'text' },
    { key: 'long', value: 'x'.repeat(200), format: 'text' },
    { key: 'opts', value: '{\n  "a": 1\n}', format: 'json' },
  ])
  assert.equal(asRecord('x'), undefined)

  assert.equal(prettyJson({ a: 1 }), '{\n  "a": 1\n}')
  const cyclic: Record<string, unknown> = {}; cyclic.self = cyclic
  assert.doesNotThrow(() => prettyJson(cyclic))

  // writeBodyData
  const wInput = { path: '/tmp/src/foo.ts', content: 'a\nb\nc' }
  const wMeta = { path: '/tmp/src/foo.ts', nodeId: 'local', bytesWritten: 10 }
  const wDone = writeBodyData(trace({ toolName: 'write', input: wInput, presentationMeta: wMeta }))
  assert.ok(wDone.path === '/tmp/src/foo.ts' && wDone.language === 'typescript' && wDone.lineCount === 3 && wDone.bytesWritten === 10)
  assert.equal(writeBodyData(trace({ toolName: 'write', input: wInput, status: 'error', isError: true, presentationMeta: wMeta })).bytesWritten, undefined)
  assert.equal(writeBodyData(trace({ toolName: 'write', input: wInput, status: 'running' })).bytesWritten, undefined)
  const wMissing = writeBodyData(trace({ toolName: 'write', input: { path: '/x' } }))
  assert.ok(wMissing.content === undefined && wMissing.lineCount === undefined)

  // readBodyData
  const rNormal = readBodyData(trace({ toolName: 'read', input: { path: 'src/x.txt' }, resultText: 'print(1)', presentationMeta: { path: '/abs/src/x.py', nodeId: 'local', content: '不应读取' } }))
  assert.ok(rNormal.content === 'print(1)' && rNormal.language === 'python' && !rNormal.isSpill)
  const rMetaOnly = readBodyData(trace({ toolName: 'read', input: { path: 'src/x.py' }, presentationMeta: { path: '/abs/src/x.py', nodeId: 'local', content: 'dead-channel' } }))
  assert.ok(rMetaOnly.content === undefined && rMetaOnly.language === 'python')
  const rSpill = readBodyData(trace({ toolName: 'read', input: { path: 'big.txt' }, resultText: 'head…\n[Artifact] id=abc path=x（调用工具 read_artifact 获取全文）', artifactRef: 'abc' }))
  assert.ok(rSpill.content?.includes('[Artifact]') && rSpill.isSpill)
  const rFallback = readBodyData(trace({ toolName: 'read', input: { path: 'a.md' }, resultText: '# t' }))
  assert.ok(rFallback.content === '# t' && rFallback.language === 'markdown')
  const rImg = readBodyData(trace({ toolName: 'read', input: { path: 'pic.png' }, resultText: '[image: image/png]', presentationMeta: { path: '/abs/pic.png', nodeId: 'local', mimeType: 'image/png' } }))
  assert.ok(rImg.mimeType === 'image/png' && rImg.imageUnsupportedByModel === undefined)
  assert.equal(readBodyData(trace({ toolName: 'read', input: { path: 'pic.png' }, resultText: '[image omitted]', presentationMeta: { path: '/abs/pic.png', nodeId: 'local', mimeType: 'image/png', imageUnsupportedByModel: 'text-only-model' } })).imageUnsupportedByModel, 'text-only-model')

  // bashBodyData & synthetic empty exit text
  const b1 = bashBodyData(trace({ input: { command: 'ls -la' }, presentationMeta: { ok: false, exitCode: 2, timedOut: false } }))
  assert.ok(b1.command === 'ls -la' && b1.exitCode === 2 && !b1.timedOut)
  const bTo = bashBodyData(trace({ presentationMeta: { ok: false, exitCode: null, timedOut: true } }))
  assert.ok(bTo.exitCode === null && bTo.timedOut)
  const bNone = bashBodyData(trace({}))
  assert.ok(bNone.command === undefined && bNone.exitCode === undefined)

  assert.ok(isSyntheticBashEmptyExitText('[exit code 7 (no output)]', 7) && !isSyntheticBashEmptyExitText('[exit code 0 (no output)]', 0) && !isSyntheticBashEmptyExitText('[exit code 7 (no output)]', null) && !isSyntheticBashEmptyExitText('[exit code 7 (no output)]\n', 7))
  assert.equal(bashBodyData(trace({ status: 'error', isError: true, input: { command: 'exit 7' }, resultText: '[exit code 7 (no output)]', presentationMeta: { ok: false, exitCode: 7, timedOut: false } })).output, undefined)
  assert.equal(bashBodyData(trace({ status: 'error', isError: true, input: { command: 'echo ...; exit 7' }, resultText: '[exit code 2 (no output)]', presentationMeta: { ok: false, exitCode: 7, timedOut: false } })).output, '[exit code 2 (no output)]')
  assert.equal(bashBodyData(trace({ status: 'error', isError: true, input: { command: 'echo err >&2; exit 7' }, resultText: 'err\n', presentationMeta: { ok: false, exitCode: 7, timedOut: false } })).output, 'err\n')
})

test('toolRowStats 与 summarizeStepGroup 统计口径（应用/待执行/插件接管、耗时隔离与并行墙钟并集）', () => {
  const validEditMeta = {
    path: '/abs/x.ts', nodeId: 'local', replaced: true,
    diff: {
      rows: [{ kind: 'context', oldLine: 1, newLine: 1, text: 'a' }, { kind: 'remove', oldLine: 2, text: 'b' }, { kind: 'add', newLine: 2, text: 'c' }, { kind: 'add', newLine: 3, text: 'd' }],
      addedLines: 2, removedLines: 1, firstChangedLine: 2, truncated: false,
    },
  }
  const applied = toolRowStats(trace({ toolName: 'edit', presentationMeta: validEditMeta }), enT)
  assert.ok(applied?.addCount === 2 && applied?.removeCount === 1 && /Applied/.test(applied?.title ?? ''))
  assert.equal(toolRowStats(trace({ toolName: 'edit', presentationMeta: { path: '/a', replaced: true } }), enT), undefined)

  const pending = toolRowStats(trace({ toolName: 'edit', status: 'running', input: { path: '/a.ts', oldText: 'x = 1', newText: 'x = 2' } }), enT)
  assert.ok(pending?.addCount === 1 && pending?.removeCount === 1 && /Pending/.test(pending?.title ?? ''))
  assert.equal(toolRowStats(trace({ toolName: 'edit', status: 'running' }), enT), undefined)
  assert.equal(toolRowStats(trace({ toolName: 'edit', status: 'error', isError: true, input: { oldText: 'a', newText: 'b' } }), enT), undefined)

  assert.equal(toolRowStats(trace({ toolName: 'write', input: { path: '/a', content: 'a\nb\nc' } }), enT)?.text, '3 lines')
  assert.equal(toolRowStats(trace({ toolName: 'write', input: { path: '/a' } }), enT), undefined)
  assert.equal(toolRowStats(trace({ toolName: 'subagent', toolView: { pluginId: 'builtin:workflow', spec: { id: 'subagent-view', toolNames: ['subagent'] } } }), enT), undefined)
  assert.equal(toolRowStats(trace({ toolName: 'bash', input: { command: 'ls' } }), enT), undefined)

  // summarizeStepGroup
  assert.deepEqual(summarizeStepGroup([
    thinkingStep('th1'),
    toolStep({ key: 't1', toolName: 'read', status: 'done', durationMs: 120 }),
    toolStep({ key: 't2', toolName: 'bash', status: 'done', isError: true, durationMs: 380 }),
    toolStep({ key: 't3', toolName: 'edit', status: 'error', isError: false, durationMs: 500 }),
    toolStep({ key: 't4', toolName: 'write', status: 'error', isError: true }),
    toolStep({ key: 't5', toolName: 'bash', status: 'running' }),
  ]), { stepCount: 6, thinkingCount: 1, toolCount: 5, errorCount: 3, runningCount: 1, toolDurationMs: 1000 })

  const noValid = summarizeStepGroup([
    thinkingStep('th1'),
    toolStep({ key: 't1', durationMs: 0 }), toolStep({ key: 't2', durationMs: -50 }),
    toolStep({ key: 't3', durationMs: Number.NaN }), toolStep({ key: 't4', durationMs: Number.POSITIVE_INFINITY }),
    toolStep({ key: 't5', status: 'unknown' }),
  ])
  assert.deepEqual(noValid, { stepCount: 6, thinkingCount: 1, toolCount: 5, errorCount: 0, runningCount: 0 })
  assert.ok(!('toolDurationMs' in noValid) && !('modelDurationMs' in noValid))
  assert.equal(summarizeStepGroup([toolStep({ durationMs: 0 }), toolStep({ durationMs: Number.NaN }), toolStep({ durationMs: 250 }), toolStep({ durationMs: 150 })]).toolDurationMs, 400)
  assert.deepEqual(summarizeStepGroup([]), { stepCount: 0, thinkingCount: 0, toolCount: 0, errorCount: 0, runningCount: 0 })

  const modelAndTool = summarizeStepGroup([
    thinkingStep('th1', { responseDurationMs: 3200 }), thinkingStep('th2', { responseDurationMs: 1800 }),
    toolStep({ durationMs: 500 }), toolStep({ durationMs: 700 }),
  ])
  assert.ok(modelAndTool.modelDurationMs === 5000 && modelAndTool.toolDurationMs === 1200)

  const noModel = summarizeStepGroup([
    thinkingStep('th1'), thinkingStep('th2', { responseDurationMs: 0 }), thinkingStep('th3', { responseDurationMs: -100 }),
    thinkingStep('th4', { responseDurationMs: Number.NaN }), thinkingStep('th5', { responseDurationMs: Number.POSITIVE_INFINITY }),
    toolStep({ durationMs: 400 }),
  ])
  assert.ok(!('modelDurationMs' in noModel) && noModel.toolDurationMs === 400)
  const partialModel = summarizeStepGroup([
    thinkingStep('th1', { responseDurationMs: 1000 }), thinkingStep('th2', { responseDurationMs: Number.NaN }), thinkingStep('th3', { responseDurationMs: 600 }),
  ])
  assert.ok(partialModel.modelDurationMs === 1600 && !('toolDurationMs' in partialModel))

  // Parallel wall union vs sequential vs missing endedAt
  const parallel = summarizeStepGroup([
    toolStep({ key: 't1', endedAt: 100_000, durationMs: 10_000 }), toolStep({ key: 't2', endedAt: 100_200, durationMs: 10_000 }),
    toolStep({ key: 't3', endedAt: 99_900, durationMs: 9_800 }), toolStep({ key: 't4', endedAt: 100_100, durationMs: 9_900 }),
  ])
  assert.ok(parallel.toolDurationMs === 39_700 && parallel.toolWallDurationMs === 10_200)
  const sequential = summarizeStepGroup([
    toolStep({ key: 's1', endedAt: 20_000, durationMs: 1_000 }), toolStep({ key: 's2', endedAt: 27_000, durationMs: 2_000 }),
  ])
  assert.ok(sequential.toolDurationMs === 3_000 && sequential.toolWallDurationMs === 3_000)
  const mixed = summarizeStepGroup([toolStep({ key: 'm1', endedAt: 50_000, durationMs: 3_000 }), toolStep({ key: 'm2', durationMs: 2_000 })])
  assert.ok(mixed.toolDurationMs === 5_000 && !('toolWallDurationMs' in mixed))
})
