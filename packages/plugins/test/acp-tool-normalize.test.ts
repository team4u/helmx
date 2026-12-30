/**
 * Unit tests for `builtin:acp` tool-call semantic normalization (`tool-normalize.ts`)
 * and sessionDoc byte-budget compaction (`turn-doc-budget.ts`).
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, test } from 'vitest'
import {
  TOOL_DIFF_MAX_ROW_CHARS,
  TOOL_DIFF_MAX_ROWS,
  TOOL_DIFF_MAX_TEXT_CHARS,
  validateEditToolResult,
} from '@helmx/protocol'
import {
  extractBashExitHeader,
  normalizeAcpToolCallSteps,
  parseMaybeJson,
  unwrapAcpToolOutput,
} from '../src/acp/tool-normalize.js'
import {
  ACP_RUNTIME_DOC_MAX_BYTES,
  ACP_TURNS_DOC_MAX_BYTES,
  compactAcpRuntimeDoc,
  compactAcpTurnsDoc,
} from '../src/acp/turn-doc-budget.js'
import type { AcpSessionRuntimeDoc, AcpTurnTrace, AcpTurnsSessionDoc } from '../src/acp/session-doc-types.js'

const identityRedact = (s: string): string => s
const secretRedact = (s: string): string => s.replace(/SUPER_SECRET/g, '[REDACTED]')

type NormInput = Parameters<typeof normalizeAcpToolCallSteps>[0]
type NormOpts = Partial<Parameters<typeof normalizeAcpToolCallSteps>[1]>

const normSteps = (call: Partial<NormInput> & { toolCallId: string }, opts: NormOpts = {}) =>
  normalizeAcpToolCallSteps({ kind: 'edit', status: 'completed', ...call }, { afterContentIndex: 0, nodeId: 'local', redact: identityRedact, ...opts })

const normCall = (call: Partial<NormInput> & { toolCallId: string }, opts: NormOpts = {}) => normSteps(call, opts)[0]!

function expectEdit(meta: unknown) {
  assert.ok(meta !== undefined)
  const validated = validateEditToolResult(meta)
  if (!validated.ok) assert.fail(validated.error)
  return validated.value
}

describe('ACP tool-call semantic normalization', () => {
  test.each([
    {
      name: 'execute -> bash unwraps JSON envelope, extracts exitCode, strips header & redacts',
      call: {
        toolCallId: 'tc_exec_1', kind: 'execute', title: 'Run tests', startedAt: 1000, updatedAt: 1450,
        rawInput: JSON.stringify({ CommandLine: 'pnpm test -- secret=SUPER_SECRET', Cwd: '/srv/repo' }),
        rawOutput: JSON.stringify({ output: 'Command exited with code 0.\n\nCommand output:\nPASS 12 tests (SUPER_SECRET)\n' }),
      },
      opts: { afterContentIndex: 1, redact: secretRedact },
      expected: {
        callId: 'tc_exec_1', toolName: 'bash', input: { command: 'pnpm test -- secret=[REDACTED]', cwd: '/srv/repo' },
        status: 'done', isError: false, resultText: 'PASS 12 tests ([REDACTED])\n', presentationMeta: { exitCode: 0 },
        startedAt: 1000, endedAt: 1450, durationMs: 450, afterContentIndex: 1,
      },
    },
    {
      name: 'execute -> bash marks non-zero exitCode as error and handles empty output',
      call: {
        toolCallId: 'tc_exec_err', kind: 'execute', startedAt: 2000, updatedAt: 2200,
        rawInput: { cmd: ['git', 'diff', '--exit-code'] },
        rawOutput: { output: 'Command exited with code 1.\n\nCommand output:\n' },
      },
      expected: { toolName: 'bash', input: { command: 'git diff --exit-code' }, status: 'error', isError: true, resultText: undefined, presentationMeta: { exitCode: 1 } },
    },
    {
      name: 'execute -> bash omits exitCode when unreported and preserves running status',
      call: { toolCallId: 'tc_exec_run', kind: 'execute', title: 'Build project', status: 'in_progress', startedAt: 3000, updatedAt: 3050, rawInput: { command: 'pnpm build' } },
      opts: { afterContentIndex: 2 },
      expected: { toolName: 'bash', status: 'running', isError: false, endedAt: undefined, durationMs: undefined, presentationMeta: undefined },
    },
    {
      name: 'read normalizes Path/StartLine/EndLine and unwraps ACP content blocks',
      call: {
        toolCallId: 'tc_read_1', kind: 'read', title: 'Read src/app.ts', startedAt: 4000, updatedAt: 4120,
        rawInput: { Path: '/srv/repo/src/app.ts', StartLine: 10, EndLine: 25 },
        content: [{ type: 'content', content: { type: 'text', text: '{"content":"export const x = 1\\nexport const y = 2\\n"}' } }],
      },
      opts: { afterContentIndex: 3 },
      expected: { toolName: 'read', input: { path: '/srv/repo/src/app.ts', offset: 10, limit: 16 }, resultText: 'export const x = 1\nexport const y = 2\n', presentationMeta: { path: '/srv/repo/src/app.ts', nodeId: 'local' }, durationMs: 120 },
    },
    {
      name: 'write normalizes path + content and sets honest bytesWritten on completion',
      call: {
        toolCallId: 'tc_write_1', toolName: 'write_file', startedAt: 5000, updatedAt: 5040,
        rawInput: { TargetFile: 'src/hello.ts', CodeContent: 'export const hello = "world"\n' },
        rawOutput: { output: 'Wrote file successfully' },
      },
      opts: { afterContentIndex: 4, nodeId: 'gpu-1' },
      expected: {
        toolName: 'write', input: { path: 'src/hello.ts', content: 'export const hello = "world"\n' }, resultText: 'Wrote file successfully',
        presentationMeta: { path: 'src/hello.ts', nodeId: 'gpu-1', bytesWritten: Buffer.byteLength('export const hello = "world"\n', 'utf8') },
      },
    },
    {
      name: 'edit without diff/oldText/newText omits presentationMeta honestly while keeping input.path',
      call: { toolCallId: 'tc_edit_nodiff', startedAt: 6200, updatedAt: 6250, locations: [{ path: 'src/plain.ts' }], rawOutput: { output: 'Edited' } },
      opts: { afterContentIndex: 1 },
      expected: { toolName: 'edit', input: { path: 'src/plain.ts' }, presentationMeta: undefined, resultText: 'Edited' },
    },
    {
      name: 'MCP / unknown tool prefers explicit toolName over other and parses structured JSON input',
      call: {
        toolCallId: 'tc_mcp_1', kind: 'other', toolName: 'mcp__helmx__helmx_action', title: 'Call helmx_action',
        startedAt: 7000, updatedAt: 7300,
        rawInput: '{"actionId":"builtin:notes.vaults","input":{}}',
        rawOutput: [{ type: 'text', text: '{"result":"2 vaults found"}' }],
      },
      expected: { toolName: 'mcp__helmx__helmx_action', input: { actionId: 'builtin:notes.vaults', input: {} }, resultText: '2 vaults found', status: 'done' },
    },
  ])('$name', ({ call, opts, expected }) => {
    const step = normCall(call, opts)
    for (const [k, v] of Object.entries(expected)) assert.deepEqual((step as unknown as Record<string, unknown>)[k], v, `mismatch on ${k}`)
  })

  test('MCP metadata survives clipped display content only for the matching successful action', () => {
    const actionId = 'demo.create'
    const details = { path: 'Doc.md', label: 'SUPER_SECRET' }
    const rawOutput = { content: [{ type: 'text', text: 'x'.repeat(30_000) }], _meta: { 'helmx/presentation': { actionId, details } } }
    const call = { toolCallId: 'create', kind: 'other', toolName: 'mcp__helmx__helmx_action', rawInput: { actionId }, rawOutput }
    for (const toolName of [call.toolName, 'demo_create']) {
      const step = normCall({ ...call, toolName }, { redact: secretRedact })
      assert.deepEqual(step.presentationMeta, { path: 'Doc.md', label: '[REDACTED]' })
      assert.ok(step.resultText!.length < 30_000)
    }
    const invalid = normCall({ ...call, rawOutput: { _meta: { 'helmx/presentation': { actionId, details: { text: 'x'.repeat(70000) } } } } })
    assert.ok(!invalid.presentationMeta && invalid.resultText?.includes('Invalid MCP presentation'))
    for (const override of [{ status: 'error' }, { rawInput: { actionId: 'demo.other' } }, { rawOutput: { content: JSON.stringify(rawOutput) } }]) {
      assert.equal(normCall({ ...call, ...override }).presentationMeta, undefined)
    }
  })

  test('edit Target/Replacement, ACP diff content block, and helper edge cases', () => {
    const step = normCall({
      toolCallId: 'tc_edit_1', title: 'Edit src/config.ts', startedAt: 6000, updatedAt: 6090,
      rawInput: { Path: 'src/config.ts', Target: 'const port = 3000\nconst host = "localhost"\n', Replacement: 'const port = 3202\nconst host = "localhost"\nconst debug = true\n', StartLine: 12 },
      rawOutput: { content: 'Updated src/config.ts' },
    }, { afterContentIndex: 2 })
    assert.equal(step.toolName, 'edit')
    assert.deepEqual(step.input, { path: 'src/config.ts', oldText: 'const port = 3000\nconst host = "localhost"\n', newText: 'const port = 3202\nconst host = "localhost"\nconst debug = true\n' })
    assert.equal(step.resultText, 'Updated src/config.ts')
    const r1 = expectEdit(step.presentationMeta)
    assert.deepEqual({ path: r1.path, nodeId: r1.nodeId, added: r1.diff.addedLines, removed: r1.diff.removedLines, first: r1.diff.firstChangedLine }, { path: 'src/config.ts', nodeId: 'local', added: 2, removed: 1, first: 12 })

    const diffStep = normCall({
      toolCallId: 'tc_edit_diff', startedAt: 6100, updatedAt: 6150,
      content: [{ type: 'diff', path: 'README.md', oldText: 'old title\n', newText: 'new title\n' }],
    }, { afterContentIndex: 1 })
    assert.equal(diffStep.toolName, 'edit')
    assert.deepEqual(diffStep.input, { path: 'README.md' })
    const r2 = expectEdit(diffStep.presentationMeta)
    assert.equal(r2.diff.firstChangedLine, 1)
    assert.equal(r2.diff.lineNumbersKnown, undefined)

    assert.deepEqual(parseMaybeJson('{"a":1}'), { a: 1 })
    assert.equal(parseMaybeJson('{not-json'), '{not-json')
    assert.equal(parseMaybeJson('plain text'), 'plain text')
    assert.deepEqual(extractBashExitHeader('Command exited with code 0.\n\nCommand output:\nline1\nline2'), { exitCode: 0, output: 'line1\nline2' })
    assert.deepEqual(extractBashExitHeader('Exit code: 2\nboom'), { exitCode: 2, output: 'boom' })
    assert.deepEqual(unwrapAcpToolOutput({ stdout: 'out', stderr: 'err', exit_code: 1 }, undefined), { text: 'out\nerr', exitCode: 1, diffs: [], unifiedDiffs: [] })
  })

  test('edit unified diff: multi-file CRLF split, redaction, zero-start clamp, bad patch fallback, and U+2028/U+2029 headers', () => {
    const patch = [
      'diff --git a/src/a.ts b/src/a.ts', '--- a/src/a.ts', '+++ b/src/a.ts',
      '@@ -10,3 +10,4 @@ function demo() {', ' const keep = 1', '-const secret = "SUPER_SECRET"',
      '+const secret = "safe"', '+const extra = true', ' return keep', '\\ No newline at end of file',
      'diff --git a/src/b.ts b/src/b.ts', '--- a/src/b.ts', '+++ b/src/b.ts', '@@ -1,2 +0,0 @@', '-deleted1', '-deleted2',
    ].join('\r\n')
    const steps = normSteps({ toolCallId: 'tc_edit_unified_1', locations: [{ path: 'src/a.ts' }], rawOutput: { output: patch } }, { afterContentIndex: 1, redact: secretRedact })
    assert.deepEqual(steps.map((s) => s.callId), ['tc_edit_unified_1#0', 'tc_edit_unified_1#1'])

    const fileA = expectEdit(steps[0]!.presentationMeta)
    assert.deepEqual({ path: fileA.path, add: fileA.diff.addedLines, rem: fileA.diff.removedLines, first: fileA.diff.firstChangedLine, trunc: fileA.diff.truncated }, { path: 'src/a.ts', add: 2, rem: 1, first: 11, trunc: false })
    assert.deepEqual(fileA.diff.rows, [
      { kind: 'context', oldLine: 10, newLine: 10, text: 'const keep = 1' },
      { kind: 'remove', oldLine: 11, text: 'const secret = "[REDACTED]"' },
      { kind: 'add', newLine: 11, text: 'const secret = "safe"' },
      { kind: 'add', newLine: 12, text: 'const extra = true' },
      { kind: 'context', oldLine: 12, newLine: 13, text: 'return keep' },
    ])
    const fileB = expectEdit(steps[1]!.presentationMeta)
    assert.deepEqual({ path: fileB.path, add: fileB.diff.addedLines, rem: fileB.diff.removedLines, first: fileB.diff.firstChangedLine }, { path: 'src/b.ts', add: 0, rem: 2, first: 1 })
    assert.deepEqual(fileB.diff.rows, [{ kind: 'remove', oldLine: 1, text: 'deleted1' }, { kind: 'remove', oldLine: 2, text: 'deleted2' }])

    const del = expectEdit(normCall({ toolCallId: 'tc_del', locations: [{ path: 'src/gone.ts' }], rawOutput: { output: '@@ -1,2 +0,0 @@\n-line1\n-line2\n' } }, { afterContentIndex: 1 }).presentationMeta)
    assert.deepEqual({ first: del.diff.firstChangedLine, rem: del.diff.removedLines, add: del.diff.addedLines }, { first: 1, rem: 2, add: 0 })

    // Malformed / context-only / unsafe-line patches rejected and fall back to pairs
    for (const bad of ['Updated @@ marker without hunk header', '@@ -1,2 +1,2 @@\n same1\n same2\n', '@@ -1,2 +1,2 @@\nnot prefixed\n', '@@ -999999999999999999999,1 +1,1 @@\n-old\n+new\n']) {
      assert.equal(normCall({ toolCallId: 'bad1', locations: [{ path: 'src/x.ts' }], rawOutput: { output: bad } }).presentationMeta, undefined)
      const fb = expectEdit(normCall({ toolCallId: 'bad2', rawInput: { path: 'src/x.ts', oldText: 'old\n', newText: 'new\n' }, rawOutput: { output: bad } }).presentationMeta)
      assert.deepEqual([fb.diff.removedLines, fb.diff.addedLines], [1, 1])
    }

    // U+2028/U+2029 in hunk headers accepted without losing patches or falling back to pairs
    const patchSep = ['@@ -12,2 +12,2 @@ function demo(\u2028) {', '-oldLine', '+newLine', ' keepLine', '--- a/next.ts', '+++ b/next.ts', '@@ -25,1 +25,1 @@ section\u2029end', '-old2', '+new2'].join('\n')
    const withPairs = normSteps({ toolCallId: 'u1', rawInput: { path: 'src/sep.ts', oldText: 'pairOld\n', newText: 'pairNew\n', StartLine: 7 }, rawOutput: { output: patchSep } })
    assert.equal(withPairs.length, 2)
    assert.deepEqual(withPairs.map((s) => { const d = expectEdit(s.presentationMeta).diff; return [d.firstChangedLine, d.addedLines, d.removedLines] }), [[12, 1, 1], [25, 1, 1]])
    const withoutPairs = normSteps({ toolCallId: 'u2', locations: [{ path: 'src/sep.ts' }], rawOutput: { output: patchSep } })
    assert.deepEqual(withoutPairs.map((s) => expectEdit(s.presentationMeta).diff.rows.length), [3, 2])
  })

  test('edit diff budgets (MAX_ROWS, MAX_TEXT_CHARS, redact-before-clamp MAX_ROW_CHARS, large fallback, multi-pair) & pair diff edge cases', () => {
    const manyAdds = ['@@ -0,0 +1,200 @@', ...Array.from({ length: 200 }, (_, i) => `+line ${i + 1}`)].join('\n')
    const rowDiff = expectEdit(normCall({ toolCallId: 'r1', locations: [{ path: 'src/big.ts' }], rawOutput: { output: manyAdds } }).presentationMeta).diff
    assert.deepEqual([rowDiff.rows.length, rowDiff.addedLines, rowDiff.truncated], [TOOL_DIFF_MAX_ROWS, 200, true])

    const charOverflow = ['@@ -0,0 +1,11 @@', ...Array.from({ length: 10 }, () => `+${'a'.repeat(3_500)}`), '+short tail line'].join('\n')
    const charDiff = expectEdit(normCall({ toolCallId: 'r2', locations: [{ path: 'src/wide.ts' }], rawOutput: { output: charOverflow } }).presentationMeta).diff
    assert.ok(charDiff.rows.reduce((sum, r) => sum + r.text.length, 0) <= TOOL_DIFF_MAX_TEXT_CHARS)
    assert.deepEqual([charDiff.rows.length, charDiff.addedLines, charDiff.truncated], [9, 11, true])
    assert.ok(charDiff.rows.every((r) => r.text !== 'short tail line'))

    const secretAtBoundary = `${'x'.repeat(TOOL_DIFF_MAX_ROW_CHARS - 4)}SUPER_SECRET_TAIL`
    const longDiff = expectEdit(normCall({ toolCallId: 'r3', rawInput: { path: 'src/long.ts', oldText: 'short\n', newText: `${secretAtBoundary}\n` } }, { redact: secretRedact }).presentationMeta).diff
    const added = longDiff.rows.find((r) => r.kind === 'add')!
    assert.equal(added.text.length, TOOL_DIFF_MAX_ROW_CHARS)
    assert.equal(added.text.includes('SUPER_SECRET'), false)
    assert.equal(longDiff.truncated, true)

    const oldHuge = ['prefix1', 'prefix2', ...Array.from({ length: 1_200 }, (_, i) => `old-${i}`), 'suffix1'].join('\n')
    const newHuge = ['prefix1', 'prefix2', ...Array.from({ length: 1_200 }, (_, i) => `new-${i}`), 'suffix1'].join('\n')
    const hugeDiff = expectEdit(normCall({ toolCallId: 'r4', rawInput: { path: 'src/huge.ts', oldText: oldHuge, newText: newHuge } }).presentationMeta).diff
    assert.deepEqual([hugeDiff.rows.length, hugeDiff.addedLines, hugeDiff.removedLines, hugeDiff.lineNumbersKnown, hugeDiff.firstChangedLine, hugeDiff.truncated], [TOOL_DIFF_MAX_ROWS, 1_200, 1_200, false, undefined, true])
    assert.deepEqual(hugeDiff.rows.slice(0, 3), [{ kind: 'context', oldLine: 1, newLine: 1, text: 'prefix1' }, { kind: 'context', oldLine: 2, newLine: 2, text: 'prefix2' }, { kind: 'remove', oldLine: 3, text: 'old-0' }])

    // Blank line preservation, multi-edits, CRLF no-op
    const blankDiff = expectEdit(normCall({ toolCallId: 'b1', rawInput: { path: 'src/blank.ts', oldText: 'a\n\nb\n', newText: 'a\nb\n' } }).presentationMeta).diff
    assert.deepEqual([blankDiff.removedLines, blankDiff.addedLines, blankDiff.lineNumbersKnown, blankDiff.firstChangedLine], [1, 0, false, undefined])
    assert.deepEqual(blankDiff.rows, [{ kind: 'context', oldLine: 1, newLine: 1, text: 'a' }, { kind: 'remove', oldLine: 2, text: '' }, { kind: 'context', oldLine: 3, newLine: 2, text: 'b' }])

    const multiDiff = expectEdit(normCall({ toolCallId: 'b2', rawInput: { path: 'src/multi.ts', edits: [{ oldText: '', newText: 'added\n', startLine: 4 }, { oldText: 'removed\n', newText: '', startLine: 20 }] } }).presentationMeta).diff
    assert.deepEqual([multiDiff.addedLines, multiDiff.removedLines, multiDiff.firstChangedLine], [1, 1, 4])
    assert.deepEqual(multiDiff.rows, [{ kind: 'add', newLine: 4, text: 'added' }, { kind: 'remove', oldLine: 20, text: 'removed' }])
    assert.equal(normCall({ toolCallId: 'b3', rawInput: { path: 'src/eol.ts', oldText: 'a\r\nb\r\n', newText: 'a\nb' } }).presentationMeta, undefined)

    // Cross-pair cell/display budgets + trailing Myers exact counts
    const manyBigEdits = Array.from({ length: 10 }, (_, p) => ({
      oldText: Array.from({ length: 650 }, (_, i) => `old-${p}-${i}`).join('\n'),
      newText: Array.from({ length: 650 }, (_, i) => `new-${p}-${i}`).join('\n'),
      startLine: p * 650 + 1,
    }))
    const bigMulti = expectEdit(normCall({ toolCallId: 'm1', rawInput: { path: 'src/big-multi.ts', edits: manyBigEdits } }).presentationMeta).diff
    assert.deepEqual([bigMulti.rows.length, bigMulti.addedLines, bigMulti.removedLines, bigMulti.firstChangedLine, bigMulti.truncated], [TOOL_DIFF_MAX_ROWS, 6_500, 6_500, 1, true])

    const tailDiff = expectEdit(normCall({
      toolCallId: 'm2',
      rawInput: {
        path: 'src/budget-tail.ts',
        edits: [
          { oldText: '', newText: Array.from({ length: TOOL_DIFF_MAX_ROWS }, (_, i) => `head-${i}`).join('\n'), startLine: 1 },
          { oldText: 'commonPrefix\na\nmid\nb\ncommonSuffix\n', newText: 'commonPrefix\nx\nmid\ny\ncommonSuffix\n', startLine: 300 },
        ],
      },
    }).presentationMeta).diff
    assert.deepEqual([tailDiff.rows.length, tailDiff.truncated, tailDiff.addedLines, tailDiff.removedLines], [TOOL_DIFF_MAX_ROWS, true, TOOL_DIFF_MAX_ROWS + 2, 2])
  })

  test('whole-file ACP diff (±3 context & >256 KiB offset), metadata filediff, *** Begin Patch, and Codex changes[]', () => {
    const oldLines = Array.from({ length: 500 }, (_, i) => `const line_${i + 1} = ${i + 1}`)
    const newLines = [...oldLines]
    newLines[19] = 'const line_20 = "updated_early"'
    newLines[449] = 'const line_450 = "updated_late"'
    const whole = expectEdit(normCall({ toolCallId: 'w1', content: [{ type: 'diff', path: 'src/large.ts', oldText: `${oldLines.join('\n')}\n`, newText: `${newLines.join('\n')}\n` }] }).presentationMeta)
    assert.deepEqual([whole.path, whole.diff.addedLines, whole.diff.removedLines, whole.diff.firstChangedLine, whole.diff.lineNumbersKnown, whole.diff.truncated], ['src/large.ts', 2, 2, 20, undefined, false])
    assert.ok(whole.diff.rows.length <= 20)
    assert.ok(whole.diff.rows.some((r) => r.kind === 'add' && r.newLine === 20 && r.text.includes('updated_early')))
    assert.ok(whole.diff.rows.some((r) => r.kind === 'add' && r.newLine === 450 && r.text.includes('updated_late')))

    const baseLine = `export const padding = '${'x'.repeat(90)}'`
    const oldBig = Array.from({ length: 2_600 }, (_, i) => `${baseLine} // L${i + 1}`)
    const newBig = [...oldBig]
    newBig[2_499] = `${baseLine} // CHANGED_AT_2500`
    const [oldText, newText] = [`${oldBig.join('\n')}\n`, `${newBig.join('\n')}\n`]
    assert.ok(oldText.length + newText.length > 256 * 1024)
    const oversized = expectEdit(normCall({ toolCallId: 'w2', content: [{ type: 'diff', path: 'src/huge-whole.ts', oldText, newText }] }).presentationMeta).diff
    assert.deepEqual([oversized.addedLines, oversized.removedLines, oversized.firstChangedLine, oversized.truncated], [1, 1, 2500, false])
    assert.ok(oversized.rows.some((r) => r.kind === 'add' && r.newLine === 2500))

    const metaPatch = ['Index: src/meta.ts', '===================================================================', '--- src/meta.ts', '+++ src/meta.ts', '@@ -40,3 +40,3 @@', ' keepBefore', '-oldValue', '+newValue', ' keepAfter'].join('\n')
    const metaRes = expectEdit(normCall({
      toolCallId: 'w3', rawInput: { filepath: 'src/meta.ts', oldString: 'oldValue', newString: 'newValue' },
      rawOutput: { output: 'Edit applied successfully.', metadata: { filediff: { file: 'src/meta.ts', patch: metaPatch, additions: 1, deletions: 1 } } },
    }).presentationMeta)
    assert.deepEqual([metaRes.path, metaRes.diff.firstChangedLine, metaRes.diff.addedLines, metaRes.diff.removedLines, metaRes.diff.lineNumbersKnown], ['src/meta.ts', 41, 1, 1, undefined])

    const beginPatch = ['*** Begin Patch', '*** Update File: src/one.ts', '@@', ' const a = 1', '-const b = 2', '+const b = 3', '*** Add File: src/two.ts', '+export const created = true', '*** Delete File: src/three.ts', '-export const removed = true', '*** End Patch'].join('\n')
    const beginSteps = normSteps({ toolCallId: 'bp', toolName: 'apply_patch', rawInput: { patch: beginPatch } }, { afterContentIndex: 2 })
    assert.deepEqual(
      beginSteps.map((s) => { const r = expectEdit(s.presentationMeta); return [r.path, r.diff.addedLines, r.diff.removedLines, r.diff.firstChangedLine, r.diff.lineNumbersKnown] }),
      [['src/one.ts', 1, 1, undefined, false], ['src/two.ts', 1, 0, 1, undefined], ['src/three.ts', 0, 1, 1, undefined]],
    )

    const codexSteps = normSteps({
      toolCallId: 'cx',
      rawInput: {
        changes: [
          { path: 'src/old-name.ts', kind: { type: 'update', move_path: 'src/new-name.ts' }, diff: '@@ -8,2 +8,2 @@\n-old\n+new\n keep\n' },
          { path: 'src/fresh.ts', kind: 'add', diff: 'line1\nline2\n' },
        ],
      },
    }, { afterContentIndex: 3 })
    assert.deepEqual(
      codexSteps.map((s) => { const r = expectEdit(s.presentationMeta); return [r.path, r.diff.addedLines, r.diff.firstChangedLine] }),
      [['src/new-name.ts', 1, 8], ['src/fresh.ts', 2, 1]],
    )
  })
})

describe('ACP sessionDoc byte-budget compaction (turn-doc-budget.ts)', () => {
  const makeBigEditStep = (idx: number) => normCall({
    toolCallId: `tc_edit_${idx}`,
    rawInput: {
      path: `src/file-${idx}.ts`,
      oldText: Array.from({ length: 60 }, (_, l) => `const old_${idx}_${l} = "${'x'.repeat(120)}"`).join('\n'),
      newText: Array.from({ length: 65 }, (_, l) => `const new_${idx}_${l} = "${'y'.repeat(120)}"`).join('\n'),
    },
    rawOutput: { output: `edited src/file-${idx}.ts\n${'z'.repeat(8_000)}` },
  })
  const makeTurn = (id: number, stepCount: number): AcpTurnTrace => ({
    turnId: `turn_${id}`, taskId: id, attempt: 1, assistantTimestamp: 1_700_000_000_000 + id * 1000,
    toolSteps: Array.from({ length: stepCount }, (_, i) => makeBigEditStep(id * 100 + i)),
    agentId: 'agy', agentName: 'Antigravity CLI', model: 'acp/agy/gemini-4-hydrogen', upstreamModelId: 'gemini-4-hydrogen',
    nodeId: 'code', cwd: '/workspace/app', status: 'completed', contextUsed: 120_000 + id * 1000, contextSize: 1_048_576,
    mcpStatus: 'mounted', startedAt: 1_700_000_000_000 + id * 1000, updatedAt: 1_700_000_000_500 + id * 1000, finishedAt: 1_700_000_000_500 + id * 1000,
  })
  const baseBinding = { agentId: 'agy', agentName: 'Antigravity CLI', nodeId: 'code', cwd: '/workspace/app', mcpStatus: 'mounted' as const, contextSize: 1_048_576 }

  const actionId = 'example.offer'
  const accepted = (code: string) => {
    const input = { code, language: 'example' }
    const inputSha256 = createHash('sha256').update(JSON.stringify(input)).digest('hex')
    return {
      toolCallId: 'bound', toolName: 'helmx_action', kind: 'other', rawInput: { actionId, input },
      rawOutput: { accepted: true, inputSha256, language: input.language, warnings: ['a'.repeat(1300)] },
    }
  }

  test('only an input matching its receipt after redaction can retain long arguments', () => {
    const raw = accepted('中'.repeat(42000))
    const step = normCall(raw)
    assert.deepEqual(step.input, raw.rawInput)
    assert.deepEqual(JSON.parse(step.resultText!), raw.rawOutput)
    for (const bad of [
      accepted('中'.repeat(50000)), accepted('x'.repeat(16378) + 'SUPER_SECRET'),
      { ...raw, rawInput: { actionId, input: { ...raw.rawInput.input, code: 'a'.repeat(42000) } } },
    ]) {
      const unavailable = normCall(bad, { redact: secretRedact })
      assert.deepEqual(unavailable.input, { actionId, _truncated: true })
      assert.ok(!JSON.stringify(unavailable).includes('SUPER_SECRET'))
    }
    const command = normCall({ ...raw, kind: 'execute', toolName: 'bash', rawInput: { command: 'test' },
      rawOutput: { exitCode: 1, output: JSON.stringify(raw.rawOutput) } })
    assert.equal(command.status, 'error')
    assert.deepEqual(command.input, { command: 'test' })
    const ordinary = normCall({ ...raw, rawOutput: { accepted: true } })
    assert.deepEqual(ordinary.input, { actionId, input: { language: 'example', code: '中'.repeat(16381) + '...' } })
  })

  test('runtime and archive reduce other previews first and keep only routing when a whole input no longer fits', () => {
    const first = normCall(accepted('x'.repeat(20000)))
    const next = normCall({ ...accepted('y'.repeat(20000)), toolCallId: 'newer' })
    const turn = { ...makeTurn(1, 0), toolSteps: [first, next, makeBigEditStep(2)] }
    const runtime: AcpSessionRuntimeDoc = { ...baseBinding, processState: 'running', activeTurn: turn, updatedAt: 1 }
    const archive = { turns: [turn] }
    for (const compact of [
      (max: number) => compactAcpRuntimeDoc(runtime, max).activeTurn!.toolSteps,
      (max: number) => compactAcpTurnsDoc(archive, max).turns[0]!.toolSteps,
    ]) {
      assert.deepEqual(compact(52000).slice(0, 2), [first, next])
      const limited = compact(24000)
      assert.deepEqual(limited[0]!.input, { actionId, _truncated: true })
      assert.equal(limited[0]!.resultText, undefined)
      assert.deepEqual(limited[1], next)
      assert.ok(Buffer.byteLength(JSON.stringify(limited)) < 24000)
      assert.deepEqual(compact(1800)[1]!.input, { actionId, _truncated: true })
    }
    assert.deepEqual(turn.toolSteps.slice(0, 2), [first, next])
  })

  test('fast path returns under-budget docs untouched; oversized acp_turns and live acp_runtime compact cleanly', () => {
    const smallTurns: AcpTurnsSessionDoc = { turns: [makeTurn(1, 1)], lastBinding: { ...baseBinding, contextUsed: 12_345, updatedAt: 1_700_000_001_000 } }
    assert.equal(compactAcpTurnsDoc(smallTurns, ACP_TURNS_DOC_MAX_BYTES), smallTurns)
    const smallRuntime: AcpSessionRuntimeDoc = { ...baseBinding, processState: 'running', contextUsed: 12_345, activeTurn: makeTurn(1, 1), updatedAt: 1_700_000_001_000 }
    assert.equal(compactAcpRuntimeDoc(smallRuntime, ACP_RUNTIME_DOC_MAX_BYTES), smallRuntime)

    const oversized: AcpTurnsSessionDoc = { turns: [makeTurn(1, 20), makeTurn(2, 20), makeTurn(3, 10)], lastBinding: { ...baseBinding, contextUsed: 451_139, updatedAt: 1_700_000_005_000 } }
    assert.ok(Buffer.byteLength(JSON.stringify(oversized), 'utf8') > 1_000_000)
    const compacted = compactAcpTurnsDoc(oversized, 180 * 1024)
    assert.ok(Buffer.byteLength(JSON.stringify(compacted), 'utf8') <= 180 * 1024)
    assert.deepEqual(compacted.lastBinding, oversized.lastBinding)
    assert.equal(compacted.turns.at(-1)?.turnId, 'turn_3')
    for (const turn of compacted.turns) {
      for (const step of turn.toolSteps) {
        if (step.toolName === 'edit' && step.presentationMeta !== undefined) {
          const v = expectEdit(step.presentationMeta)
          assert.deepEqual([v.diff.addedLines, v.diff.removedLines], [65, 60])
        }
      }
    }

    const liveTurn = makeTurn(1, 12)
    const latestStep = liveTurn.toolSteps.at(-1)!
    const runtime: AcpSessionRuntimeDoc = { ...baseBinding, processState: 'running', contextUsed: 88_000, activeTurn: liveTurn, updatedAt: 1_700_000_009_000 }
    assert.ok(Buffer.byteLength(JSON.stringify(runtime), 'utf8') > 200 * 1024)
    const compactedRt = compactAcpRuntimeDoc(runtime, 140 * 1024)
    assert.ok(Buffer.byteLength(JSON.stringify(compactedRt), 'utf8') <= 140 * 1024)
    assert.equal(compactedRt.contextUsed, 88_000)
    assert.deepEqual(compactedRt.activeTurn?.toolSteps.at(-1), latestStep)
  })
})
