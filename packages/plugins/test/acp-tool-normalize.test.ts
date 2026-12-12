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
import { validateEditToolResult } from '@helmx/protocol'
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
})
