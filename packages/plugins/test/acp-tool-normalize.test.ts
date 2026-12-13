/**
 * Unit tests for `builtin:acp` tool-call semantic normalization (`tool-normalize.ts`):
 * - JSON string rawInput/rawOutput parsing (never double-stringifying);
 * - JSON output envelope unwrapping (`{"output":"Command exited with code 0..."}`, `{"content":"..."}`, ACP content blocks);
 * - Canonical `bash` / `read` / `write` / `edit` mapping matching native `ToolExpandedBody` & `TurnTouchedFilesBar`;
 * - MCP / unknown tool name resolution (never noisy `'other'`);
 * - Secret redaction, timing (`startedAt` / `endedAt` / `durationMs`), and honesty (never fabricating missing fields).
 */
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import {
  TOOL_DIFF_MAX_ROW_CHARS,
  TOOL_DIFF_MAX_ROWS,
  TOOL_DIFF_MAX_TEXT_CHARS,
  validateEditToolResult,
} from '@helmx/protocol'
import {
  extractBashExitHeader,
  normalizeAcpToolCall,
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

type NormInput = Parameters<typeof normalizeAcpToolCall>[0]
type NormOpts = Partial<Parameters<typeof normalizeAcpToolCall>[1]>

function normCall(call: Partial<NormInput> & { toolCallId: string }, opts: NormOpts = {}) {
  return normalizeAcpToolCall(
    { kind: 'edit', status: 'completed', ...call },
    { afterContentIndex: 0, nodeId: 'local', redact: identityRedact, ...opts },
  )
}

function expectValidEditResult(meta: unknown) {
  assert.ok(meta !== undefined)
  const validated = validateEditToolResult(meta)
  if (!validated.ok) assert.fail(validated.error)
  return validated.value
}

describe('ACP tool-call semantic normalization', () => {
  test('execute -> bash unwraps JSON output envelope, extracts exitCode, and strips header', () => {
    const step = normCall(
      {
        toolCallId: 'tc_exec_1',
        kind: 'execute',
        title: 'Run tests',
        startedAt: 1000,
        updatedAt: 1450,
        rawInput: JSON.stringify({ CommandLine: 'pnpm test -- secret=SUPER_SECRET', Cwd: '/srv/repo' }),
        rawOutput: JSON.stringify({
          output: 'Command exited with code 0.\n\nCommand output:\nPASS 12 tests (SUPER_SECRET)\n',
        }),
      },
      { afterContentIndex: 1, redact: secretRedact },
    )
    assert.equal(step.callId, 'tc_exec_1')
    assert.equal(step.toolName, 'bash')
    assert.deepEqual(step.input, { command: 'pnpm test -- secret=[REDACTED]', cwd: '/srv/repo' })
    assert.equal(step.status, 'done')
    assert.equal(step.isError, false)
    assert.equal(step.resultText, 'PASS 12 tests ([REDACTED])\n')
    assert.deepEqual(step.presentationMeta, { exitCode: 0 })
    assert.equal(step.startedAt, 1000)
    assert.equal(step.endedAt, 1450)
    assert.equal(step.durationMs, 450)
    assert.equal(step.afterContentIndex, 1)
  })

  test('execute -> bash marks non-zero exit code as error and handles empty output cleanly', () => {
    const step = normCall({
      toolCallId: 'tc_exec_err',
      kind: 'execute',
      startedAt: 2000,
      updatedAt: 2200,
      rawInput: { cmd: ['git', 'diff', '--exit-code'] },
      rawOutput: { output: 'Command exited with code 1.\n\nCommand output:\n' },
    })
    assert.equal(step.toolName, 'bash')
    assert.deepEqual(step.input, { command: 'git diff --exit-code' })
    assert.equal(step.status, 'error')
    assert.equal(step.isError, true)
    assert.equal(step.resultText, undefined)
    assert.deepEqual(step.presentationMeta, { exitCode: 1 })
  })

  test('execute -> bash does not fabricate exitCode when unreported and preserves running status', () => {
    const running = normCall(
      {
        toolCallId: 'tc_exec_run',
        kind: 'execute',
        title: 'Build project',
        status: 'in_progress',
        startedAt: 3000,
        updatedAt: 3050,
        rawInput: { command: 'pnpm build' },
      },
      { afterContentIndex: 2 },
    )
    assert.equal(running.toolName, 'bash')
    assert.equal(running.status, 'running')
    assert.equal(running.isError, false)
    assert.equal(running.endedAt, undefined)
    assert.equal(running.durationMs, undefined)
    assert.equal(running.presentationMeta, undefined)
  })

  test('read normalizes Path/StartLine/EndLine and unwraps ACP content blocks', () => {
    const step = normCall(
      {
        toolCallId: 'tc_read_1',
        kind: 'read',
        title: 'Read src/app.ts',
        startedAt: 4000,
        updatedAt: 4120,
        rawInput: { Path: '/srv/repo/src/app.ts', StartLine: 10, EndLine: 25 },
        content: [
          { type: 'content', content: { type: 'text', text: '{"content":"export const x = 1\\nexport const y = 2\\n"}' } },
        ],
      },
      { afterContentIndex: 3 },
    )
    assert.equal(step.toolName, 'read')
    assert.deepEqual(step.input, { path: '/srv/repo/src/app.ts', offset: 10, limit: 16 })
    assert.equal(step.resultText, 'export const x = 1\nexport const y = 2\n')
    assert.deepEqual(step.presentationMeta, { path: '/srv/repo/src/app.ts', nodeId: 'local' })
    assert.equal(step.durationMs, 120)
  })

  test('write normalizes path + content and sets honest bytesWritten on completion', () => {
    const fileContent = 'export const hello = "world"\n'
    const step = normCall(
      {
        toolCallId: 'tc_write_1',
        toolName: 'write_file',
        startedAt: 5000,
        updatedAt: 5040,
        rawInput: { TargetFile: 'src/hello.ts', CodeContent: fileContent },
        rawOutput: { output: 'Wrote file successfully' },
      },
      { afterContentIndex: 4, nodeId: 'gpu-1' },
    )
    assert.equal(step.toolName, 'write')
    assert.deepEqual(step.input, { path: 'src/hello.ts', content: fileContent })
    assert.equal(step.resultText, 'Wrote file successfully')
    assert.deepEqual(step.presentationMeta, {
      path: 'src/hello.ts',
      nodeId: 'gpu-1',
      bytesWritten: Buffer.byteLength(fileContent, 'utf8'),
    })
  })

  test('edit normalizes Target/Replacement and produces schema-valid ToolEditDiff presentationMeta', () => {
    const step = normCall(
      {
        toolCallId: 'tc_edit_1',
        title: 'Edit src/config.ts',
        startedAt: 6000,
        updatedAt: 6090,
        rawInput: {
          Path: 'src/config.ts',
          Target: 'const port = 3000\nconst host = "localhost"\n',
          Replacement: 'const port = 3202\nconst host = "localhost"\nconst debug = true\n',
          StartLine: 12,
        },
        rawOutput: { content: 'Updated src/config.ts' },
      },
      { afterContentIndex: 2 },
    )
    assert.equal(step.toolName, 'edit')
    assert.deepEqual(step.input, {
      path: 'src/config.ts',
      oldText: 'const port = 3000\nconst host = "localhost"\n',
      newText: 'const port = 3202\nconst host = "localhost"\nconst debug = true\n',
    })
    assert.equal(step.resultText, 'Updated src/config.ts')
    const res = expectValidEditResult(step.presentationMeta)
    assert.equal(res.path, 'src/config.ts')
    assert.equal(res.nodeId, 'local')
    assert.equal(res.diff.addedLines, 2)
    assert.equal(res.diff.removedLines, 1)
    assert.equal(res.diff.firstChangedLine, 12)
  })

  test('edit from ACP diff content block builds valid ToolEditDiff even without rawInput old/new', () => {
    const step = normCall(
      {
        toolCallId: 'tc_edit_diff',
        startedAt: 6100,
        updatedAt: 6150,
        content: [{ type: 'diff', path: 'README.md', oldText: 'old title\n', newText: 'new title\n' }],
      },
      { afterContentIndex: 1 },
    )
    assert.equal(step.toolName, 'edit')
    assert.deepEqual(step.input, { path: 'README.md', oldText: 'old title\n', newText: 'new title\n' })
    expectValidEditResult(step.presentationMeta)
  })

  test('edit without diff/oldText/newText omits presentationMeta honestly while keeping input.path', () => {
    const step = normCall(
      {
        toolCallId: 'tc_edit_nodiff',
        startedAt: 6200,
        updatedAt: 6250,
        locations: [{ path: 'src/plain.ts' }],
        rawOutput: { output: 'Edited' },
      },
      { afterContentIndex: 1 },
    )
    assert.equal(step.toolName, 'edit')
    assert.deepEqual(step.input, { path: 'src/plain.ts' })
    assert.equal(step.presentationMeta, undefined)
    assert.equal(step.resultText, 'Edited')
  })

  test('MCP / unknown tool prefers explicit tool name over noisy other and parses structured JSON input', () => {
    const step = normCall({
      toolCallId: 'tc_mcp_1',
      kind: 'other',
      toolName: 'mcp__helmx__helmx_action',
      title: 'Call helmx_action',
      startedAt: 7000,
      updatedAt: 7300,
      rawInput: '{"actionId":"builtin:notes.vaults","input":{}}',
      rawOutput: [{ type: 'text', text: '{"result":"2 vaults found"}' }],
    })
    assert.equal(step.toolName, 'mcp__helmx__helmx_action')
    assert.deepEqual(step.input, { actionId: 'builtin:notes.vaults', input: {} })
    assert.equal(step.resultText, '2 vaults found')
    assert.equal(step.status, 'done')
  })

  test('parseMaybeJson, unwrapAcpToolOutput, and extractBashExitHeader handle edge cases cleanly', () => {
    assert.deepEqual(parseMaybeJson('{"a":1}'), { a: 1 })
    assert.equal(parseMaybeJson('{not-json'), '{not-json')
    assert.equal(parseMaybeJson('plain text'), 'plain text')
    assert.deepEqual(extractBashExitHeader('Command exited with code 0.\n\nCommand output:\nline1\nline2'), {
      exitCode: 0,
      output: 'line1\nline2',
    })
    assert.deepEqual(extractBashExitHeader('Exit code: 2\nboom'), { exitCode: 2, output: 'boom' })
    assert.deepEqual(unwrapAcpToolOutput({ stdout: 'out', stderr: 'err', exit_code: 1 }, undefined), {
      text: 'out\nerr',
      exitCode: 1,
      diffs: [],
    })
  })

  test('edit unified diff parses multi-hunk CRLF patches, redacts secrets, clamps zero-start deletions, and skips file headers', () => {
    const patch = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -10,3 +10,4 @@ function demo() {',
      ' const keep = 1',
      '-const secret = "SUPER_SECRET"',
      '+const secret = "safe"',
      '+const extra = true',
      ' return keep',
      '\\ No newline at end of file',
      'diff --git a/src/b.ts b/src/b.ts',
      '--- a/src/b.ts',
      '+++ b/src/b.ts',
      '@@ -1,2 +0,0 @@',
      '-deleted1',
      '-deleted2',
    ].join('\r\n')

    const { diff } = expectValidEditResult(
      normCall(
        { toolCallId: 'tc_edit_unified_1', locations: [{ path: 'src/a.ts' }], rawOutput: { output: patch } },
        { afterContentIndex: 1, redact: secretRedact },
      ).presentationMeta,
    )
    assert.equal(diff.addedLines, 2)
    assert.equal(diff.removedLines, 3)
    assert.equal(diff.firstChangedLine, 11)
    assert.equal(diff.truncated, false)
    assert.deepEqual(diff.rows, [
      { kind: 'context', oldLine: 10, newLine: 10, text: 'const keep = 1' },
      { kind: 'remove', oldLine: 11, text: 'const secret = "[REDACTED]"' },
      { kind: 'add', newLine: 11, text: 'const secret = "safe"' },
      { kind: 'add', newLine: 12, text: 'const extra = true' },
      { kind: 'context', oldLine: 12, newLine: 13, text: 'return keep' },
      { kind: 'remove', oldLine: 1, text: 'deleted1' },
      { kind: 'remove', oldLine: 2, text: 'deleted2' },
    ])

    const del = expectValidEditResult(
      normCall(
        {
          toolCallId: 'tc_edit_unified_del',
          locations: [{ path: 'src/gone.ts' }],
          rawOutput: { output: '@@ -1,2 +0,0 @@\n-line1\n-line2\n' },
        },
        { afterContentIndex: 1 },
      ).presentationMeta,
    )
    assert.equal(del.diff.firstChangedLine, 1)
    assert.equal(del.diff.removedLines, 2)
    assert.equal(del.diff.addedLines, 0)
  })

  test('edit unified diff rejects malformed, context-only, or unsafe-line patches and falls back to pairs', () => {
    for (const badOutput of [
      'Updated @@ marker without hunk header',
      '@@ -1,2 +1,2 @@\n same1\n same2\n',
      '@@ -1,2 +1,2 @@\nnot prefixed\n',
      '@@ -999999999999999999999,1 +1,1 @@\n-old\n+new\n',
    ]) {
      const noPairs = normCall({
        toolCallId: 'tc_edit_bad_only',
        locations: [{ path: 'src/x.ts' }],
        rawOutput: { output: badOutput },
      })
      assert.equal(noPairs.presentationMeta, undefined, `expected undefined for bad unified diff: ${badOutput}`)

      const fallback = expectValidEditResult(
        normCall({
          toolCallId: 'tc_edit_bad_fallback',
          rawInput: { path: 'src/x.ts', oldText: 'old\n', newText: 'new\n' },
          rawOutput: { output: badOutput },
        }).presentationMeta,
      )
      assert.equal(fallback.diff.removedLines, 1)
      assert.equal(fallback.diff.addedLines, 1)
    }
  })

  test('edit diff enforces TOOL_DIFF_MAX_ROWS, contiguous TOOL_DIFF_MAX_TEXT_CHARS, redact-before-clamp TOOL_DIFF_MAX_ROW_CHARS, and large-edit fallback', () => {
    const manyAdds = ['@@ -0,0 +1,200 @@', ...Array.from({ length: 200 }, (_, i) => `+line ${i + 1}`)].join('\n')
    const rowDiff = expectValidEditResult(
      normCall({ toolCallId: 'tc_edit_max_rows', locations: [{ path: 'src/big.ts' }], rawOutput: { output: manyAdds } })
        .presentationMeta,
    ).diff
    assert.equal(rowDiff.rows.length, TOOL_DIFF_MAX_ROWS)
    assert.equal(rowDiff.addedLines, 200)
    assert.equal(rowDiff.truncated, true)

    const chunkLine = 'a'.repeat(3_500)
    const charOverflow = [
      '@@ -0,0 +1,11 @@',
      ...Array.from({ length: 10 }, () => `+${chunkLine}`),
      '+short tail line',
    ].join('\n')
    const charDiff = expectValidEditResult(
      normCall({
        toolCallId: 'tc_edit_max_chars',
        locations: [{ path: 'src/wide.ts' }],
        rawOutput: { output: charOverflow },
      }).presentationMeta,
    ).diff
    assert.ok(charDiff.rows.reduce((sum, r) => sum + r.text.length, 0) <= TOOL_DIFF_MAX_TEXT_CHARS)
    assert.equal(charDiff.rows.length, 9)
    assert.equal(charDiff.addedLines, 11)
    assert.equal(charDiff.truncated, true)
    assert.ok(charDiff.rows.every((r) => r.text !== 'short tail line'))

    const secretAtBoundary = `${'x'.repeat(TOOL_DIFF_MAX_ROW_CHARS - 4)}SUPER_SECRET_TAIL`
    const longDiff = expectValidEditResult(
      normCall(
        {
          toolCallId: 'tc_edit_max_row_chars',
          rawInput: { path: 'src/long.ts', oldText: 'short\n', newText: `${secretAtBoundary}\n` },
        },
        { redact: secretRedact },
      ).presentationMeta,
    ).diff
    const added = longDiff.rows.find((r) => r.kind === 'add')
    assert.ok(added !== undefined)
    assert.equal(added.text.length, TOOL_DIFF_MAX_ROW_CHARS)
    assert.equal(added.text.includes('SUPER_SECRET'), false)
    assert.equal(longDiff.truncated, true)

    const oldHuge = ['prefix1', 'prefix2', ...Array.from({ length: 1_200 }, (_, i) => `old-${i}`), 'suffix1'].join('\n')
    const newHuge = ['prefix1', 'prefix2', ...Array.from({ length: 1_200 }, (_, i) => `new-${i}`), 'suffix1'].join('\n')
    const hugeDiff = expectValidEditResult(
      normCall({
        toolCallId: 'tc_edit_huge_fallback',
        rawInput: { path: 'src/huge.ts', oldText: oldHuge, newText: newHuge },
      }).presentationMeta,
    ).diff
    assert.equal(hugeDiff.rows.length, TOOL_DIFF_MAX_ROWS)
    assert.equal(hugeDiff.addedLines, 1_200)
    assert.equal(hugeDiff.removedLines, 1_200)
    assert.equal(hugeDiff.firstChangedLine, 3)
    assert.equal(hugeDiff.truncated, true)
    assert.deepEqual(hugeDiff.rows.slice(0, 3), [
      { kind: 'context', oldLine: 1, newLine: 1, text: 'prefix1' },
      { kind: 'context', oldLine: 2, newLine: 2, text: 'prefix2' },
      { kind: 'remove', oldLine: 3, text: 'old-0' },
    ])
  })

  test('edit pair diff preserves blank lines, supports multi-edits and pure add/delete, and treats CRLF-only changes as no-op', () => {
    const blankDiff = expectValidEditResult(
      normCall({
        toolCallId: 'tc_edit_blank',
        rawInput: { path: 'src/blank.ts', oldText: 'a\n\nb\n', newText: 'a\nb\n' },
      }).presentationMeta,
    ).diff
    assert.equal(blankDiff.removedLines, 1)
    assert.equal(blankDiff.addedLines, 0)
    assert.equal(blankDiff.firstChangedLine, 2)
    assert.deepEqual(blankDiff.rows, [
      { kind: 'context', oldLine: 1, newLine: 1, text: 'a' },
      { kind: 'remove', oldLine: 2, text: '' },
      { kind: 'context', oldLine: 3, newLine: 2, text: 'b' },
    ])

    const multiDiff = expectValidEditResult(
      normCall({
        toolCallId: 'tc_edit_multi',
        rawInput: {
          path: 'src/multi.ts',
          edits: [
            { oldText: '', newText: 'added\n', startLine: 4 },
            { oldText: 'removed\n', newText: '', startLine: 20 },
          ],
        },
      }).presentationMeta,
    ).diff
    assert.equal(multiDiff.addedLines, 1)
    assert.equal(multiDiff.removedLines, 1)
    assert.equal(multiDiff.firstChangedLine, 4)
    assert.deepEqual(multiDiff.rows, [
      { kind: 'add', newLine: 4, text: 'added' },
      { kind: 'remove', oldLine: 20, text: 'removed' },
    ])

    const crlfOnly = normCall({
      toolCallId: 'tc_edit_crlf_noop',
      rawInput: { path: 'src/eol.ts', oldText: 'a\r\nb\r\n', newText: 'a\nb' },
    })
    assert.equal(crlfOnly.presentationMeta, undefined)
  })

  test('edit unified diff accepts U+2028/U+2029 in hunk section headers without losing patches or falling back to pairs', () => {
    const patchWithSep = [
      '@@ -12,2 +12,2 @@ function demo(\u2028) {',
      '-oldLine',
      '+newLine',
      ' keepLine',
      '--- a/next.ts',
      '+++ b/next.ts',
      '@@ -25,1 +25,1 @@ section\u2029end',
      '-old2',
      '+new2',
    ].join('\n')

    const withPairsDiff = expectValidEditResult(
      normCall({
        toolCallId: 'tc_edit_u2028_pairs',
        rawInput: { path: 'src/sep.ts', oldText: 'pairOld\n', newText: 'pairNew\n', StartLine: 7 },
        rawOutput: { output: patchWithSep },
      }).presentationMeta,
    ).diff
    assert.equal(withPairsDiff.firstChangedLine, 12)
    assert.equal(withPairsDiff.addedLines, 2)
    assert.equal(withPairsDiff.removedLines, 2)

    const withoutPairsDiff = expectValidEditResult(
      normCall({
        toolCallId: 'tc_edit_u2028_only',
        locations: [{ path: 'src/sep.ts' }],
        rawOutput: { output: patchWithSep },
      }).presentationMeta,
    ).diff
    assert.equal(withoutPairsDiff.firstChangedLine, 12)
    assert.equal(withoutPairsDiff.rows.length, 5)
  })

  test('edit multi-pair diff applies cross-pair cell/display budgets and falls back linearly with accurate counts', () => {
    const manyBigEdits = Array.from({ length: 10 }, (_, p) => ({
      oldText: Array.from({ length: 650 }, (_, i) => `old-${p}-${i}`).join('\n'),
      newText: Array.from({ length: 650 }, (_, i) => `new-${p}-${i}`).join('\n'),
      startLine: p * 650 + 1,
    }))
    const bigDiff = expectValidEditResult(
      normCall({
        toolCallId: 'tc_edit_multi_big_budget',
        rawInput: { path: 'src/big-multi.ts', edits: manyBigEdits },
      }).presentationMeta,
    ).diff
    assert.equal(bigDiff.rows.length, TOOL_DIFF_MAX_ROWS)
    assert.equal(bigDiff.addedLines, 6_500)
    assert.equal(bigDiff.removedLines, 6_500)
    assert.equal(bigDiff.firstChangedLine, 1)
    assert.equal(bigDiff.truncated, true)

    // Display budget caps emitted rows without disabling Myers counting for subsequent small pairs
    // while cross-pair cell budget remains available (keeps total +/- counts accurate on truncated diffs).
    const tailDiff = expectValidEditResult(
      normCall({
        toolCallId: 'tc_edit_post_display_budget',
        rawInput: {
          path: 'src/budget-tail.ts',
          edits: [
            {
              oldText: '',
              newText: Array.from({ length: TOOL_DIFF_MAX_ROWS }, (_, i) => `head-${i}`).join('\n'),
              startLine: 1,
            },
            {
              oldText: 'commonPrefix\na\nmid\nb\ncommonSuffix\n',
              newText: 'commonPrefix\nx\nmid\ny\ncommonSuffix\n',
              startLine: 300,
            },
          ],
        },
      }).presentationMeta,
    ).diff
    assert.equal(tailDiff.rows.length, TOOL_DIFF_MAX_ROWS)
    assert.equal(tailDiff.truncated, true)
    // Myers matches unchanged `mid` inside the trailing pair, yielding exact +162/-2 totals.
    assert.equal(tailDiff.addedLines, TOOL_DIFF_MAX_ROWS + 2)
    assert.equal(tailDiff.removedLines, 2)
  })
})

describe('ACP sessionDoc byte-budget compaction (turn-doc-budget.ts)', () => {
  const makeBigEditStep = (idx: number) =>
    normCall({
      toolCallId: `tc_edit_${idx}`,
      rawInput: {
        path: `src/file-${idx}.ts`,
        oldText: Array.from({ length: 60 }, (_, line) => `const old_${idx}_${line} = "${'x'.repeat(120)}"`).join('\n'),
        newText: Array.from({ length: 65 }, (_, line) => `const new_${idx}_${line} = "${'y'.repeat(120)}"`).join('\n'),
      },
      rawOutput: { output: `edited src/file-${idx}.ts\n${'z'.repeat(8_000)}` },
    })

  const makeTurn = (id: number, stepCount: number): AcpTurnTrace => ({
    turnId: `turn_${id}`,
    taskId: id,
    attempt: 1,
    assistantTimestamp: 1_700_000_000_000 + id * 1000,
    toolSteps: Array.from({ length: stepCount }, (_, i) => makeBigEditStep(id * 100 + i)),
    agentId: 'agy',
    agentName: 'Antigravity CLI',
    model: 'acp/agy/gemini-4-hydrogen',
    upstreamModelId: 'gemini-4-hydrogen',
    nodeId: 'code',
    cwd: '/workspace/app',
    status: 'completed',
    contextUsed: 120_000 + id * 1000,
    contextSize: 1_048_576,
    mcpStatus: 'mounted',
    startedAt: 1_700_000_000_000 + id * 1000,
    updatedAt: 1_700_000_000_500 + id * 1000,
    finishedAt: 1_700_000_000_500 + id * 1000,
  })

  test('returns under-budget documents untouched (zero-copy fast path)', () => {
    const smallTurns: AcpTurnsSessionDoc = {
      turns: [makeTurn(1, 1)],
      lastBinding: {
        agentId: 'agy',
        agentName: 'Antigravity CLI',
        nodeId: 'code',
        cwd: '/workspace/app',
        mcpStatus: 'mounted',
        contextUsed: 12_345,
        contextSize: 1_048_576,
        updatedAt: 1_700_000_001_000,
      },
    }
    assert.equal(compactAcpTurnsDoc(smallTurns, ACP_TURNS_DOC_MAX_BYTES), smallTurns)

    const smallRuntime: AcpSessionRuntimeDoc = {
      agentId: 'agy',
      agentName: 'Antigravity CLI',
      nodeId: 'code',
      cwd: '/workspace/app',
      processState: 'running',
      mcpStatus: 'mounted',
      contextUsed: 12_345,
      contextSize: 1_048_576,
      activeTurn: makeTurn(1, 1),
      updatedAt: 1_700_000_001_000,
    }
    assert.equal(compactAcpRuntimeDoc(smallRuntime, ACP_RUNTIME_DOC_MAX_BYTES), smallRuntime)
  })

  test('compacts multi-turn acp_turns below budget while preserving lastBinding, newest turn fidelity, and valid EditToolResult counts', () => {
    const oversizedDoc: AcpTurnsSessionDoc = {
      turns: [makeTurn(1, 20), makeTurn(2, 20), makeTurn(3, 10)],
      lastBinding: {
        agentId: 'agy',
        agentName: 'Antigravity CLI',
        nodeId: 'code',
        cwd: '/workspace/app',
        mcpStatus: 'mounted',
        contextUsed: 451_139,
        contextSize: 1_048_576,
        updatedAt: 1_700_000_005_000,
      },
    }
    const rawBytes = Buffer.byteLength(JSON.stringify(oversizedDoc), 'utf8')
    assert.ok(rawBytes > 1_000_000, `expected raw doc > 1 MiB, got ${rawBytes}`)

    const compacted = compactAcpTurnsDoc(oversizedDoc, 180 * 1024)
    const compactedBytes = Buffer.byteLength(JSON.stringify(compacted), 'utf8')
    assert.ok(compactedBytes <= 180 * 1024, `expected compacted <= 180 KiB, got ${compactedBytes}`)
    assert.deepEqual(compacted.lastBinding, oversizedDoc.lastBinding)
    assert.equal(compacted.turns.at(-1)?.turnId, 'turn_3')

    // Every surviving edit step with presentationMeta must still pass EditToolResult schema validation
    // with exact addedLines / removedLines counts preserved.
    for (const turn of compacted.turns) {
      for (const step of turn.toolSteps) {
        if (step.toolName === 'edit' && step.presentationMeta !== undefined) {
          const valid = validateEditToolResult(step.presentationMeta)
          assert.equal(valid.ok, true, `invalid compacted edit presentationMeta: ${valid.ok ? '' : valid.error}`)
          if (valid.ok) {
            assert.equal(valid.value.diff.addedLines, 65)
            assert.equal(valid.value.diff.removedLines, 60)
          }
        }
      }
    }
  })

  test('compacts live acp_runtime oldest steps first so the newest in-flight tool call retains full detail', () => {
    const turn = makeTurn(1, 12)
    const latestStep = turn.toolSteps.at(-1)!
    const runtime: AcpSessionRuntimeDoc = {
      agentId: 'agy',
      agentName: 'Antigravity CLI',
      nodeId: 'code',
      cwd: '/workspace/app',
      processState: 'running',
      mcpStatus: 'mounted',
      contextUsed: 88_000,
      contextSize: 1_048_576,
      activeTurn: turn,
      updatedAt: 1_700_000_009_000,
    }
    const rawBytes = Buffer.byteLength(JSON.stringify(runtime), 'utf8')
    assert.ok(rawBytes > 200 * 1024)

    const compacted = compactAcpRuntimeDoc(runtime, 140 * 1024)
    const compactedBytes = Buffer.byteLength(JSON.stringify(compacted), 'utf8')
    assert.ok(compactedBytes <= 140 * 1024, `expected runtime <= 140 KiB, got ${compactedBytes}`)
    assert.equal(compacted.contextUsed, 88_000)
    assert.deepEqual(compacted.activeTurn?.toolSteps.at(-1), latestStep)
  })
})
