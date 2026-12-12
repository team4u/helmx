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

const identityRedact = (s: string): string => s
const secretRedact = (s: string): string => s.replace(/SUPER_SECRET/g, '[REDACTED]')

describe('ACP tool-call semantic normalization', () => {
  test('execute -> bash unwraps JSON output envelope, extracts exitCode, and strips header', () => {
    const step = normalizeAcpToolCall(
      {
        toolCallId: 'tc_exec_1',
        kind: 'execute',
        title: 'Run tests',
        status: 'completed',
        startedAt: 1000,
        updatedAt: 1450,
        rawInput: JSON.stringify({ CommandLine: 'pnpm test -- secret=SUPER_SECRET', Cwd: '/srv/repo' }),
        rawOutput: JSON.stringify({
          output: 'Command exited with code 0.\n\nCommand output:\nPASS 12 tests (SUPER_SECRET)\n',
        }),
      },
      { afterContentIndex: 1, nodeId: 'local', redact: secretRedact },
    )

    assert.equal(step.callId, 'tc_exec_1')
    assert.equal(step.toolName, 'bash')
    assert.deepEqual(step.input, {
      command: 'pnpm test -- secret=[REDACTED]',
      cwd: '/srv/repo',
    })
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
    const step = normalizeAcpToolCall(
      {
        toolCallId: 'tc_exec_err',
        kind: 'execute',
        status: 'completed',
        startedAt: 2000,
        updatedAt: 2200,
        rawInput: { cmd: ['git', 'diff', '--exit-code'] },
        rawOutput: { output: 'Command exited with code 1.\n\nCommand output:\n' },
      },
      { afterContentIndex: 0, nodeId: 'local', redact: identityRedact },
    )

    assert.equal(step.toolName, 'bash')
    assert.deepEqual(step.input, { command: 'git diff --exit-code' })
    assert.equal(step.status, 'error')
    assert.equal(step.isError, true)
    assert.equal(step.resultText, undefined)
    assert.deepEqual(step.presentationMeta, { exitCode: 1 })
  })

  test('execute -> bash does not fabricate exitCode when unreported and preserves running status', () => {
    const running = normalizeAcpToolCall(
      {
        toolCallId: 'tc_exec_run',
        kind: 'execute',
        title: 'Build project',
        status: 'in_progress',
        startedAt: 3000,
        updatedAt: 3050,
        rawInput: { command: 'pnpm build' },
      },
      { afterContentIndex: 2, nodeId: 'local', redact: identityRedact },
    )

    assert.equal(running.toolName, 'bash')
    assert.equal(running.status, 'running')
    assert.equal(running.isError, false)
    assert.equal(running.endedAt, undefined)
    assert.equal(running.durationMs, undefined)
    assert.equal(running.presentationMeta, undefined)
  })

  test('read normalizes Path/StartLine/EndLine and unwraps ACP content blocks', () => {
    const step = normalizeAcpToolCall(
      {
        toolCallId: 'tc_read_1',
        kind: 'read',
        title: 'Read src/app.ts',
        status: 'completed',
        startedAt: 4000,
        updatedAt: 4120,
        rawInput: { Path: '/srv/repo/src/app.ts', StartLine: 10, EndLine: 25 },
        content: [
          { type: 'content', content: { type: 'text', text: '{"content":"export const x = 1\\nexport const y = 2\\n"}' } },
        ],
      },
      { afterContentIndex: 3, nodeId: 'local', redact: identityRedact },
    )

    assert.equal(step.toolName, 'read')
    assert.deepEqual(step.input, { path: '/srv/repo/src/app.ts', offset: 10, limit: 16 })
    assert.equal(step.resultText, 'export const x = 1\nexport const y = 2\n')
    assert.deepEqual(step.presentationMeta, { path: '/srv/repo/src/app.ts', nodeId: 'local' })
    assert.equal(step.durationMs, 120)
  })

  test('write normalizes path + content and sets honest bytesWritten on completion', () => {
    const fileContent = 'export const hello = "world"\n'
    const step = normalizeAcpToolCall(
      {
        toolCallId: 'tc_write_1',
        kind: 'edit',
        toolName: 'write_file',
        status: 'completed',
        startedAt: 5000,
        updatedAt: 5040,
        rawInput: { TargetFile: 'src/hello.ts', CodeContent: fileContent },
        rawOutput: { output: 'Wrote file successfully' },
      },
      { afterContentIndex: 4, nodeId: 'gpu-1', redact: identityRedact },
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
    const step = normalizeAcpToolCall(
      {
        toolCallId: 'tc_edit_1',
        kind: 'edit',
        title: 'Edit src/config.ts',
        status: 'completed',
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
      { afterContentIndex: 2, nodeId: 'local', redact: identityRedact },
    )

    assert.equal(step.toolName, 'edit')
    assert.deepEqual(step.input, {
      path: 'src/config.ts',
      oldText: 'const port = 3000\nconst host = "localhost"\n',
      newText: 'const port = 3202\nconst host = "localhost"\nconst debug = true\n',
    })
    assert.equal(step.resultText, 'Updated src/config.ts')
    assert.ok(step.presentationMeta !== undefined)
    const validated = validateEditToolResult(step.presentationMeta)
    assert.equal(validated.ok, true, validated.ok ? '' : validated.error)
    if (validated.ok) {
      assert.equal(validated.value.path, 'src/config.ts')
      assert.equal(validated.value.nodeId, 'local')
      assert.equal(validated.value.diff.addedLines, 2)
      assert.equal(validated.value.diff.removedLines, 1)
      assert.equal(validated.value.diff.firstChangedLine, 12)
    }
  })

  test('edit from ACP diff content block builds valid ToolEditDiff even without rawInput old/new', () => {
    const step = normalizeAcpToolCall(
      {
        toolCallId: 'tc_edit_diff',
        kind: 'edit',
        status: 'completed',
        startedAt: 6100,
        updatedAt: 6150,
        content: [
          {
            type: 'diff',
            path: 'README.md',
            oldText: 'old title\n',
            newText: 'new title\n',
          },
        ],
      },
      { afterContentIndex: 1, nodeId: 'local', redact: identityRedact },
    )

    assert.equal(step.toolName, 'edit')
    assert.deepEqual(step.input, {
      path: 'README.md',
      oldText: 'old title\n',
      newText: 'new title\n',
    })
    assert.ok(step.presentationMeta !== undefined)
    const validated = validateEditToolResult(step.presentationMeta)
    assert.equal(validated.ok, true)
  })

  test('edit without diff/oldText/newText omits presentationMeta honestly while keeping input.path', () => {
    const step = normalizeAcpToolCall(
      {
        toolCallId: 'tc_edit_nodiff',
        kind: 'edit',
        status: 'completed',
        startedAt: 6200,
        updatedAt: 6250,
        locations: [{ path: 'src/plain.ts' }],
        rawOutput: { output: 'Edited' },
      },
      { afterContentIndex: 1, nodeId: 'local', redact: identityRedact },
    )

    assert.equal(step.toolName, 'edit')
    assert.deepEqual(step.input, { path: 'src/plain.ts' })
    assert.equal(step.presentationMeta, undefined)
    assert.equal(step.resultText, 'Edited')
  })

  test('MCP / unknown tool prefers explicit tool name over noisy other and parses structured JSON input', () => {
    const step = normalizeAcpToolCall(
      {
        toolCallId: 'tc_mcp_1',
        kind: 'other',
        toolName: 'mcp__helmx__helmx_action',
        title: 'Call helmx_action',
        status: 'completed',
        startedAt: 7000,
        updatedAt: 7300,
        rawInput: '{"actionId":"builtin:notes.vaults","input":{}}',
        rawOutput: [{ type: 'text', text: '{"result":"2 vaults found"}' }],
      },
      { afterContentIndex: 0, nodeId: 'local', redact: identityRedact },
    )

    assert.equal(step.toolName, 'mcp__helmx__helmx_action')
    assert.deepEqual(step.input, { actionId: 'builtin:notes.vaults', input: {} })
    assert.equal(step.resultText, '2 vaults found')
    assert.equal(step.status, 'done')
  })

  test('parseMaybeJson, unwrapAcpToolOutput, and extractBashExitHeader handle edge cases cleanly', () => {
    assert.deepEqual(parseMaybeJson('{"a":1}'), { a: 1 })
    assert.equal(parseMaybeJson('{not-json'), '{not-json')
    assert.equal(parseMaybeJson('plain text'), 'plain text')

    assert.deepEqual(
      extractBashExitHeader('Command exited with code 0.\n\nCommand output:\nline1\nline2'),
      { exitCode: 0, output: 'line1\nline2' },
    )
    assert.deepEqual(
      extractBashExitHeader('Exit code: 2\nboom'),
      { exitCode: 2, output: 'boom' },
    )

    assert.deepEqual(
      unwrapAcpToolOutput({ stdout: 'out', stderr: 'err', exit_code: 1 }, undefined),
      { text: 'out\nerr', exitCode: 1, diffs: [] },
    )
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

    const step = normalizeAcpToolCall(
      {
        toolCallId: 'tc_edit_unified_1',
        kind: 'edit',
        status: 'completed',
        locations: [{ path: 'src/a.ts' }],
        rawOutput: { output: patch },
      },
      { afterContentIndex: 1, nodeId: 'local', redact: secretRedact },
    )

    assert.ok(step.presentationMeta !== undefined)
    const validated = validateEditToolResult(step.presentationMeta)
    assert.equal(validated.ok, true, validated.ok ? '' : validated.error)
    if (validated.ok) {
      assert.equal(validated.value.diff.addedLines, 2)
      assert.equal(validated.value.diff.removedLines, 3)
      assert.equal(validated.value.diff.firstChangedLine, 11)
      assert.equal(validated.value.diff.truncated, false)
      assert.deepEqual(validated.value.diff.rows, [
        { kind: 'context', oldLine: 10, newLine: 10, text: 'const keep = 1' },
        { kind: 'remove', oldLine: 11, text: 'const secret = "[REDACTED]"' },
        { kind: 'add', newLine: 11, text: 'const secret = "safe"' },
        { kind: 'add', newLine: 12, text: 'const extra = true' },
        { kind: 'context', oldLine: 12, newLine: 13, text: 'return keep' },
        { kind: 'remove', oldLine: 1, text: 'deleted1' },
        { kind: 'remove', oldLine: 2, text: 'deleted2' },
      ])
    }

    const deleteOnly = normalizeAcpToolCall(
      {
        toolCallId: 'tc_edit_unified_del',
        kind: 'edit',
        status: 'completed',
        locations: [{ path: 'src/gone.ts' }],
        rawOutput: { output: '@@ -1,2 +0,0 @@\n-line1\n-line2\n' },
      },
      { afterContentIndex: 1, nodeId: 'local', redact: identityRedact },
    )
    const delValid = validateEditToolResult(deleteOnly.presentationMeta)
    assert.equal(delValid.ok, true, delValid.ok ? '' : delValid.error)
    if (delValid.ok) {
      assert.equal(delValid.value.diff.firstChangedLine, 1)
      assert.equal(delValid.value.diff.removedLines, 2)
      assert.equal(delValid.value.diff.addedLines, 0)
    }
  })

  test('edit unified diff rejects malformed, context-only, or unsafe-line patches and falls back to pairs', () => {
    for (const badOutput of [
      'Updated @@ marker without hunk header',
      '@@ -1,2 +1,2 @@\n same1\n same2\n',
      '@@ -1,2 +1,2 @@\nnot prefixed\n',
      '@@ -999999999999999999999,1 +1,1 @@\n-old\n+new\n',
    ]) {
      const noPairs = normalizeAcpToolCall(
        {
          toolCallId: 'tc_edit_bad_only',
          kind: 'edit',
          status: 'completed',
          locations: [{ path: 'src/x.ts' }],
          rawOutput: { output: badOutput },
        },
        { afterContentIndex: 0, nodeId: 'local', redact: identityRedact },
      )
      assert.equal(noPairs.presentationMeta, undefined, `expected undefined for bad unified diff: ${badOutput}`)

      const withPairs = normalizeAcpToolCall(
        {
          toolCallId: 'tc_edit_bad_fallback',
          kind: 'edit',
          status: 'completed',
          rawInput: { path: 'src/x.ts', oldText: 'old\n', newText: 'new\n' },
          rawOutput: { output: badOutput },
        },
        { afterContentIndex: 0, nodeId: 'local', redact: identityRedact },
      )
      const valid = validateEditToolResult(withPairs.presentationMeta)
      assert.equal(valid.ok, true, `expected pair fallback for bad unified diff: ${badOutput}`)
      if (valid.ok) {
        assert.equal(valid.value.diff.removedLines, 1)
        assert.equal(valid.value.diff.addedLines, 1)
      }
    }
  })

  test('edit diff enforces TOOL_DIFF_MAX_ROWS, contiguous TOOL_DIFF_MAX_TEXT_CHARS, redact-before-clamp TOOL_DIFF_MAX_ROW_CHARS, and large-edit fallback', () => {
    const manyAdds = ['@@ -0,0 +1,200 @@', ...Array.from({ length: 200 }, (_, i) => `+line ${i + 1}`)].join('\n')
    const rowCapped = normalizeAcpToolCall(
      {
        toolCallId: 'tc_edit_max_rows',
        kind: 'edit',
        status: 'completed',
        locations: [{ path: 'src/big.ts' }],
        rawOutput: { output: manyAdds },
      },
      { afterContentIndex: 0, nodeId: 'local', redact: identityRedact },
    )
    const rowValid = validateEditToolResult(rowCapped.presentationMeta)
    assert.equal(rowValid.ok, true)
    if (rowValid.ok) {
      assert.equal(rowValid.value.diff.rows.length, TOOL_DIFF_MAX_ROWS)
      assert.equal(rowValid.value.diff.addedLines, 200)
      assert.equal(rowValid.value.diff.truncated, true)
    }

    const chunkLine = 'a'.repeat(3_500)
    const charOverflow = [
      '@@ -0,0 +1,11 @@',
      ...Array.from({ length: 10 }, () => `+${chunkLine}`),
      '+short tail line',
    ].join('\n')
    const charCapped = normalizeAcpToolCall(
      {
        toolCallId: 'tc_edit_max_chars',
        kind: 'edit',
        status: 'completed',
        locations: [{ path: 'src/wide.ts' }],
        rawOutput: { output: charOverflow },
      },
      { afterContentIndex: 0, nodeId: 'local', redact: identityRedact },
    )
    const charValid = validateEditToolResult(charCapped.presentationMeta)
    assert.equal(charValid.ok, true)
    if (charValid.ok) {
      const totalChars = charValid.value.diff.rows.reduce((sum, r) => sum + r.text.length, 0)
      assert.ok(totalChars <= TOOL_DIFF_MAX_TEXT_CHARS)
      assert.equal(charValid.value.diff.rows.length, 9)
      assert.equal(charValid.value.diff.addedLines, 11)
      assert.equal(charValid.value.diff.truncated, true)
      assert.ok(charValid.value.diff.rows.every((r) => r.text !== 'short tail line'))
    }

    const secretAtBoundary = `${'x'.repeat(TOOL_DIFF_MAX_ROW_CHARS - 4)}SUPER_SECRET_TAIL`
    const longRowStep = normalizeAcpToolCall(
      {
        toolCallId: 'tc_edit_max_row_chars',
        kind: 'edit',
        status: 'completed',
        rawInput: { path: 'src/long.ts', oldText: 'short\n', newText: `${secretAtBoundary}\n` },
      },
      { afterContentIndex: 0, nodeId: 'local', redact: secretRedact },
    )
    const longValid = validateEditToolResult(longRowStep.presentationMeta)
    assert.equal(longValid.ok, true)
    if (longValid.ok) {
      const added = longValid.value.diff.rows.find((r) => r.kind === 'add')
      assert.ok(added !== undefined)
      assert.equal(added.text.length, TOOL_DIFF_MAX_ROW_CHARS)
      assert.equal(added.text.includes('SUPER_SECRET'), false)
      assert.equal(longValid.value.diff.truncated, true)
    }

    const oldHuge = ['prefix1', 'prefix2', ...Array.from({ length: 1_200 }, (_, i) => `old-${i}`), 'suffix1'].join('\n')
    const newHuge = ['prefix1', 'prefix2', ...Array.from({ length: 1_200 }, (_, i) => `new-${i}`), 'suffix1'].join('\n')
    const hugePair = normalizeAcpToolCall(
      {
        toolCallId: 'tc_edit_huge_fallback',
        kind: 'edit',
        status: 'completed',
        rawInput: { path: 'src/huge.ts', oldText: oldHuge, newText: newHuge },
      },
      { afterContentIndex: 0, nodeId: 'local', redact: identityRedact },
    )
    const hugeValid = validateEditToolResult(hugePair.presentationMeta)
    assert.equal(hugeValid.ok, true, hugeValid.ok ? '' : hugeValid.error)
    if (hugeValid.ok) {
      assert.equal(hugeValid.value.diff.rows.length, TOOL_DIFF_MAX_ROWS)
      assert.equal(hugeValid.value.diff.addedLines, 1_200)
      assert.equal(hugeValid.value.diff.removedLines, 1_200)
      assert.equal(hugeValid.value.diff.firstChangedLine, 3)
      assert.equal(hugeValid.value.diff.truncated, true)
      assert.deepEqual(hugeValid.value.diff.rows.slice(0, 3), [
        { kind: 'context', oldLine: 1, newLine: 1, text: 'prefix1' },
        { kind: 'context', oldLine: 2, newLine: 2, text: 'prefix2' },
        { kind: 'remove', oldLine: 3, text: 'old-0' },
      ])
    }
  })

  test('edit pair diff preserves blank lines, supports multi-edits and pure add/delete, and treats CRLF-only changes as no-op', () => {
    const blankRemoval = normalizeAcpToolCall(
      {
        toolCallId: 'tc_edit_blank',
        kind: 'edit',
        status: 'completed',
        rawInput: { path: 'src/blank.ts', oldText: 'a\n\nb\n', newText: 'a\nb\n' },
      },
      { afterContentIndex: 0, nodeId: 'local', redact: identityRedact },
    )
    const blankValid = validateEditToolResult(blankRemoval.presentationMeta)
    assert.equal(blankValid.ok, true)
    if (blankValid.ok) {
      assert.equal(blankValid.value.diff.removedLines, 1)
      assert.equal(blankValid.value.diff.addedLines, 0)
      assert.equal(blankValid.value.diff.firstChangedLine, 2)
      assert.deepEqual(blankValid.value.diff.rows, [
        { kind: 'context', oldLine: 1, newLine: 1, text: 'a' },
        { kind: 'remove', oldLine: 2, text: '' },
        { kind: 'context', oldLine: 3, newLine: 2, text: 'b' },
      ])
    }

    const multiEdits = normalizeAcpToolCall(
      {
        toolCallId: 'tc_edit_multi',
        kind: 'edit',
        status: 'completed',
        rawInput: {
          path: 'src/multi.ts',
          edits: [
            { oldText: '', newText: 'added\n', startLine: 4 },
            { oldText: 'removed\n', newText: '', startLine: 20 },
          ],
        },
      },
      { afterContentIndex: 0, nodeId: 'local', redact: identityRedact },
    )
    const multiValid = validateEditToolResult(multiEdits.presentationMeta)
    assert.equal(multiValid.ok, true)
    if (multiValid.ok) {
      assert.equal(multiValid.value.diff.addedLines, 1)
      assert.equal(multiValid.value.diff.removedLines, 1)
      assert.equal(multiValid.value.diff.firstChangedLine, 4)
      assert.deepEqual(multiValid.value.diff.rows, [
        { kind: 'add', newLine: 4, text: 'added' },
        { kind: 'remove', oldLine: 20, text: 'removed' },
      ])
    }

    const crlfOnly = normalizeAcpToolCall(
      {
        toolCallId: 'tc_edit_crlf_noop',
        kind: 'edit',
        status: 'completed',
        rawInput: { path: 'src/eol.ts', oldText: 'a\r\nb\r\n', newText: 'a\nb' },
      },
      { afterContentIndex: 0, nodeId: 'local', redact: identityRedact },
    )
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

    const withCompetingPairs = normalizeAcpToolCall(
      {
        toolCallId: 'tc_edit_u2028_pairs',
        kind: 'edit',
        status: 'completed',
        rawInput: { path: 'src/sep.ts', oldText: 'pairOld\n', newText: 'pairNew\n', StartLine: 7 },
        rawOutput: { output: patchWithSep },
      },
      { afterContentIndex: 0, nodeId: 'local', redact: identityRedact },
    )
    const withPairsValid = validateEditToolResult(withCompetingPairs.presentationMeta)
    assert.equal(withPairsValid.ok, true, withPairsValid.ok ? '' : withPairsValid.error)
    if (withPairsValid.ok) {
      assert.equal(withPairsValid.value.diff.firstChangedLine, 12)
      assert.equal(withPairsValid.value.diff.addedLines, 2)
      assert.equal(withPairsValid.value.diff.removedLines, 2)
    }

    const withoutPairs = normalizeAcpToolCall(
      {
        toolCallId: 'tc_edit_u2028_only',
        kind: 'edit',
        status: 'completed',
        locations: [{ path: 'src/sep.ts' }],
        rawOutput: { output: patchWithSep },
      },
      { afterContentIndex: 0, nodeId: 'local', redact: identityRedact },
    )
    const withoutPairsValid = validateEditToolResult(withoutPairs.presentationMeta)
    assert.equal(withoutPairsValid.ok, true, withoutPairsValid.ok ? '' : withoutPairsValid.error)
    if (withoutPairsValid.ok) {
      assert.equal(withoutPairsValid.value.diff.firstChangedLine, 12)
      assert.equal(withoutPairsValid.value.diff.rows.length, 5)
    }
  })

  test('edit multi-pair diff applies cross-pair cell/display budgets and falls back linearly with accurate counts', () => {
    const manyBigEdits = Array.from({ length: 10 }, (_, p) => ({
      oldText: Array.from({ length: 650 }, (_, i) => `old-${p}-${i}`).join('\n'),
      newText: Array.from({ length: 650 }, (_, i) => `new-${p}-${i}`).join('\n'),
      startLine: p * 650 + 1,
    }))
    const bigMulti = normalizeAcpToolCall(
      {
        toolCallId: 'tc_edit_multi_big_budget',
        kind: 'edit',
        status: 'completed',
        rawInput: { path: 'src/big-multi.ts', edits: manyBigEdits },
      },
      { afterContentIndex: 0, nodeId: 'local', redact: identityRedact },
    )
    const bigValid = validateEditToolResult(bigMulti.presentationMeta)
    assert.equal(bigValid.ok, true, bigValid.ok ? '' : bigValid.error)
    if (bigValid.ok) {
      assert.equal(bigValid.value.diff.rows.length, TOOL_DIFF_MAX_ROWS)
      assert.equal(bigValid.value.diff.addedLines, 6_500)
      assert.equal(bigValid.value.diff.removedLines, 6_500)
      assert.equal(bigValid.value.diff.firstChangedLine, 1)
      assert.equal(bigValid.value.diff.truncated, true)
    }

    // Once pair 1 exhausts the 160-row display budget, pair 2 bypasses Myers diff and falls back to
    // linear middle counting while still trimming its common prefix/suffix and keeping truncated=true.
    const postDisplayBudget = normalizeAcpToolCall(
      {
        toolCallId: 'tc_edit_post_display_budget',
        kind: 'edit',
        status: 'completed',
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
      },
      { afterContentIndex: 0, nodeId: 'local', redact: identityRedact },
    )
    const tailValid = validateEditToolResult(postDisplayBudget.presentationMeta)
    assert.equal(tailValid.ok, true, tailValid.ok ? '' : tailValid.error)
    if (tailValid.ok) {
      assert.equal(tailValid.value.diff.rows.length, TOOL_DIFF_MAX_ROWS)
      assert.equal(tailValid.value.diff.truncated, true)
      // Linear fallback trims commonPrefix/commonSuffix, counting middle 3 lines (`a, mid, b` -> `x, mid, y`).
      assert.equal(tailValid.value.diff.addedLines, TOOL_DIFF_MAX_ROWS + 3)
      assert.equal(tailValid.value.diff.removedLines, 3)
    }
  })
})
