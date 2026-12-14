import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { HelmxError, NODE_PIPE_FRAME } from '@helmx/protocol'
import {
  applyUnsetEnv,
  createKeyedMutex,
  decodeWsRawData,
  encodePipeFrame,
  encodePipeFramesChunked,
  isValidPipeFrameType,
  normalizePipeProcessInput,
  PipeFrameDecoder,
  validateScanTreeOptions,
} from '../src/index.js'

describe('env-io shared pipe framing, WS raw-data decode, and input validators', () => {
  test('encodes and decodes 5-byte pipe frames across arbitrary 1-byte chunk splits', () => {
    assert.equal(isValidPipeFrameType(NODE_PIPE_FRAME.STDIN), true)
    assert.equal(isValidPipeFrameType(0x99), false)

    const f1 = encodePipeFrame(NODE_PIPE_FRAME.STDIN, Buffer.from('hello'))
    const f2 = encodePipeFrame(NODE_PIPE_FRAME.STDIN_EOF)
    const f3 = encodePipeFrame(NODE_PIPE_FRAME.EXIT, Buffer.from('{"exitCode":0,"signal":null}'))
    const combined = Buffer.concat([f1, f2, f3])

    const decoder = new PipeFrameDecoder()
    const decoded = []
    for (let i = 0; i < combined.length; i += 1) {
      decoded.push(...decoder.push(combined.subarray(i, i + 1)))
    }
    assert.equal(decoder.hasIncompleteFrame(), false)
    assert.equal(decoded.length, 3)
    assert.equal(decoded[0]!.type, NODE_PIPE_FRAME.STDIN)
    assert.equal(decoded[0]!.payload.toString('utf8'), 'hello')
    assert.equal(decoded[1]!.type, NODE_PIPE_FRAME.STDIN_EOF)
    assert.equal(decoded[1]!.payload.byteLength, 0)
    assert.equal(decoded[2]!.type, NODE_PIPE_FRAME.EXIT)
  })

  test('chunks large buffers and rejects protocol violations with HelmxError code node_pipe_protocol_error', () => {
    assert.deepEqual(encodePipeFramesChunked(NODE_PIPE_FRAME.STDOUT, Buffer.alloc(0), 4), [])
    const chunks = encodePipeFramesChunked(NODE_PIPE_FRAME.STDOUT, Buffer.alloc(10, 0x61), 4)
    assert.equal(chunks.length, 3)
    assert.throws(
      () => encodePipeFrame(NODE_PIPE_FRAME.STDIN_EOF, Buffer.from('x')),
      (err: unknown) => err instanceof HelmxError && err.code === 'node_pipe_protocol_error',
    )
    assert.throws(
      () => encodePipeFrame(NODE_PIPE_FRAME.STDIN, Buffer.alloc(5), 4),
      (err: unknown) => err instanceof HelmxError && err.code === 'node_pipe_protocol_error',
    )

    const decoder = new PipeFrameDecoder(4)
    const badHeader = Buffer.from([0x99, 0, 0, 0, 0])
    assert.throws(
      () => decoder.push(badHeader),
      (err: unknown) => err instanceof HelmxError && err.code === 'node_pipe_protocol_error',
    )
    assert.throws(
      () => decoder.push(Buffer.from([NODE_PIPE_FRAME.STDIN_EOF, 0, 0, 0, 0])),
      (err: unknown) => err instanceof HelmxError && err.code === 'node_pipe_protocol_error',
    )

    const oversizeDecoder = new PipeFrameDecoder(4)
    assert.throws(
      () => oversizeDecoder.push(Buffer.from([NODE_PIPE_FRAME.STDOUT, 0, 0, 0, 5])),
      (err: unknown) => err instanceof HelmxError && err.code === 'node_pipe_protocol_error',
    )

    const nonZeroEofDecoder = new PipeFrameDecoder(4)
    assert.throws(
      () => nonZeroEofDecoder.push(Buffer.from([NODE_PIPE_FRAME.STDIN_EOF, 0, 0, 0, 1])),
      (err: unknown) => err instanceof HelmxError && err.code === 'node_pipe_protocol_error',
    )
  })

  test('decodeWsRawData handles string, Buffer, Buffer[], ArrayBuffer, TypedArray and enforces maxBytes', () => {
    assert.equal(decodeWsRawData('abc', 4), 'abc')
    assert.equal(decodeWsRawData(Buffer.from('hello'), 5), 'hello')
    assert.equal(decodeWsRawData([Buffer.from('ab'), Buffer.from('cd')], 4), 'abcd')
    assert.equal(decodeWsRawData(new Uint8Array([0x78, 0x79]), 4), 'xy')
    const ab = new Uint8Array([0x6f, 0x6b]).buffer
    assert.equal(decodeWsRawData(ab, 4), 'ok')
    assert.throws(
      () => decodeWsRawData('12345', 4),
      (err: unknown) => (err as { code?: string })?.code === 'invalid',
    )
    assert.throws(
      () => decodeWsRawData([Buffer.from('123'), Buffer.from('45')], 4),
      (err: unknown) => (err as { code?: string })?.code === 'invalid',
    )
    assert.throws(
      () => decodeWsRawData(42, 4),
      (err: unknown) => (err as { code?: string })?.code === 'invalid',
    )
  })

  test('normalizePipeProcessInput validates both Hub (no pipeId) and Node (requirePipeId) inputs', () => {
    const hubOk = normalizePipeProcessInput(
      { command: 'cat', args: ['-n'], cwd: '/workspace', env: { FOO: 'bar' }, detached: true, timeoutMs: 2500.9 },
      { label: 'openPipeProcess' },
    )
    assert.equal(hubOk.ok, true)
    if (hubOk.ok) {
      assert.equal(hubOk.value.pipeId, undefined)
      assert.equal(hubOk.value.command, 'cat')
      assert.deepEqual(hubOk.value.args, ['-n'])
      assert.deepEqual(hubOk.value.env, { FOO: 'bar' })
      assert.equal(hubOk.value.detached, true)
      assert.equal(hubOk.value.detachable, false)
      assert.equal(hubOk.value.timeoutMs, 2500)
    }

    const nodeOk = normalizePipeProcessInput(
      { pipeId: 'p-1', command: 'cat', cwd: '/workspace' },
      { label: 'nodePipeOpen', requirePipeId: true },
    )
    assert.equal(nodeOk.ok, true)
    if (nodeOk.ok) {
      assert.equal(nodeOk.value.pipeId, 'p-1')
    }

    const nodeMissingId = normalizePipeProcessInput(
      { command: 'cat', cwd: '/workspace' },
      { label: 'nodePipeOpen', requirePipeId: true },
    )
    assert.equal(nodeMissingId.ok, false)

    const unknownField = normalizePipeProcessInput(
      { command: 'cat', cwd: '/workspace', extra: 1 },
      { label: 'openPipeProcess' },
    )
    assert.equal(unknownField.ok, false)
    if (!unknownField.ok) {
      assert.match(unknownField.message, /unknown field/)
      assert.deepEqual(unknownField.details, { key: 'extra' })
    }

    const badEnvKey = normalizePipeProcessInput(
      { command: 'cat', cwd: '/workspace', env: { 'BAD=KEY': '1' } },
      { label: 'openPipeProcess' },
    )
    assert.equal(badEnvKey.ok, false)
  })

  test('normalizePipeProcessInput validates and normalizes unsetEnv (exact keys, * globs, dedupe, 64 cap)', () => {
    const ok = normalizePipeProcessInput(
      {
        command: 'psmux',
        cwd: 'C:\\',
        env: { PSMUX_DATA_DIR: 'C:\\data' },
        unsetEnv: ['PSMUX_*_DEBUG', 'TMUX', 'PSMUX', 'SHELL', 'TMUX', 'PSMUX_*', 'NO_PROXY*', 'X_NO_PROXY_*', 'A*_B', 'PSMUX_*_DEBUG*'],
      },
      { label: 'openPipeProcess' },
    )
    assert.equal(ok.ok, true)
    if (ok.ok) {
      assert.deepEqual(ok.value.unsetEnv, [
        'PSMUX_*_DEBUG',
        'TMUX',
        'PSMUX',
        'SHELL',
        'PSMUX_*',
        'NO_PROXY*',
        'X_NO_PROXY_*',
        'A*_B',
        'PSMUX_*_DEBUG*',
      ])
      assert.deepEqual(ok.value.env, { PSMUX_DATA_DIR: 'C:\\data' })
    }

    const omitted = normalizePipeProcessInput({ command: 'cat', cwd: '/workspace' })
    assert.equal(omitted.ok, true)
    if (omitted.ok) assert.equal(omitted.value.unsetEnv, undefined)

    const emptyList = normalizePipeProcessInput({ command: 'cat', cwd: '/workspace', unsetEnv: [] })
    assert.equal(emptyList.ok, true)
    if (emptyList.ok) assert.equal(emptyList.value.unsetEnv, undefined)

    const rejects: Array<[unknown, RegExp]> = [
      ['TMUX', /unsetEnv must be an array/],
      [{ 0: 'TMUX' }, /unsetEnv must be an array/],
      [['TMUX', 'PSMUX_=X'], /unsetEnv\[1\] must be a non-empty env key name/],
      [['TMUX', ''], /unsetEnv\[1\] must be a non-empty env key name/],
      [['*'], /unsetEnv\[0\] must be a non-empty env key name/],
      [['**'], /unsetEnv\[0\] must be a non-empty env key name/],
      [['A**'], /unsetEnv\[0\] must be a non-empty env key name/],
      [['A**_B'], /unsetEnv\[0\] must be a non-empty env key name/],
      [['*_DEBUG'], /unsetEnv\[0\] must be a non-empty env key name/],
      [['1TMUX'], /unsetEnv\[0\] must be a non-empty env key name/],
      [['TMUX\u0000'], /unsetEnv\[0\] must be a non-empty env key name/],
      [['TM UX'], /unsetEnv\[0\] must be a non-empty env key name/],
      [['A.B'], /unsetEnv\[0\] must be a non-empty env key name/],
      [['A|B'], /unsetEnv\[0\] must be a non-empty env key name/],
      [['X'.repeat(65)], /unsetEnv\[0\] must be a non-empty env key name/],
      [[42], /unsetEnv\[0\] must be a non-empty env key name/],
      [Array.from({ length: 65 }, (_, i) => `K${i}`), /unsetEnv accepts at most 64 entries/],
    ]
    for (const [unsetEnv, expected] of rejects) {
      const res = normalizePipeProcessInput({ command: 'cat', cwd: '/workspace', unsetEnv }, { label: 'nodePipeOpen' })
      assert.equal(res.ok, false, `should reject ${JSON.stringify(unsetEnv)}`)
      if (!res.ok) assert.match(res.message, expected)
    }
    // 64 entries is the inclusive entry cap and 64 chars (1 leading + 63) the inclusive length bound.
    const atCap = normalizePipeProcessInput({
      command: 'cat',
      cwd: '/workspace',
      unsetEnv: [...Array.from({ length: 63 }, (_, i) => `K${i}`), 'X'.repeat(64)],
    })
    assert.equal(atCap.ok, true)
    if (atCap.ok) assert.equal(atCap.value.unsetEnv?.length, 64)

    const nodeWithUnsetEnv = normalizePipeProcessInput(
      { pipeId: 'p-1', command: 'cat', cwd: '/workspace', unsetEnv: ['SHELL'] },
      { label: 'nodePipeOpen', requirePipeId: true },
    )
    assert.equal(nodeWithUnsetEnv.ok, true)
    if (nodeWithUnsetEnv.ok) assert.deepEqual(nodeWithUnsetEnv.value.unsetEnv, ['SHELL'])
  })

  test('applyUnsetEnv removes exact keys and * glob matches with win32 case-insensitivity, preserving the rest', () => {
    const base = (): Record<string, string> => ({
      PATH: '/usr/bin',
      Path: 'C:\\Windows',
      PSMUX_CC_DEBUG: '1',
      psmux_latency_log: '1',
      PSMUX: 'outer',
      TMUX: '/tmp/s,1',
      SHELL: '/bin/bash',
      SHELLS: '/etc/shells',
      NO_PROXY: 'localhost',
      X_NO_PROXY_EXTRA: 'x',
      KEEP: '1',
    })

    // POSIX: exact-case match only; `SHELL` does not remove `SHELLS`, lowercase variants survive.
    const posix = applyUnsetEnv(base(), ['PSMUX_*_DEBUG', 'TMUX', 'PSMUX', 'SHELL'], 'linux')
    assert.deepEqual(posix, {
      PATH: '/usr/bin',
      Path: 'C:\\Windows',
      psmux_latency_log: '1',
      SHELLS: '/etc/shells',
      NO_PROXY: 'localhost',
      X_NO_PROXY_EXTRA: 'x',
      KEEP: '1',
    })

    // win32: every case variant of an exact key is removed and glob matching ignores case; a lowercase
    // host variable that no pattern covers (`psmux_latency_log`) survives untouched.
    const win = applyUnsetEnv(base(), ['psmux_*_debug', 'tmux', 'Psmux', 'shell', 'PSMUX_LATENCY_*'], 'win32')
    assert.deepEqual(win, {
      PATH: '/usr/bin',
      Path: 'C:\\Windows',
      SHELLS: '/etc/shells',
      NO_PROXY: 'localhost',
      X_NO_PROXY_EXTRA: 'x',
      KEEP: '1',
    })

    // Leading / infix / trailing globs on win32 (a pattern must start with a letter or underscore);
    // `PSMUX_*_DEBUG*` combines infix and trailing `*` and must match both `PSMUX_CC_DEBUG` and `PSMUX_CC_DEBUG2`.
    const globs = applyUnsetEnv(base(), ['P*_DEBUG', 'NO_PROXY*', 'X_*_EXTRA', 'PSMUX*', 'S*'], 'win32')
    assert.deepEqual(globs, { PATH: '/usr/bin', Path: 'C:\\Windows', TMUX: '/tmp/s,1', KEEP: '1' })
    const infixTrailing = applyUnsetEnv({ ...base(), PSMUX_CC_DEBUG2: 'x', PSMUX_CC_LOG: 'y' }, ['PSMUX_*_DEBUG*'], 'linux')
    assert.deepEqual(Object.keys(infixTrailing).filter((k) => k.startsWith('PSMUX')), ['PSMUX', 'PSMUX_CC_LOG'])

    // POSIX keeps every case variant an exact-case pattern does not name (globs are case-sensitive there too).
    const posixGlobs = applyUnsetEnv(base(), ['PSMUX_*', 'no_proxy*'], 'linux')
    assert.deepEqual(posixGlobs, {
      PATH: '/usr/bin',
      Path: 'C:\\Windows',
      psmux_latency_log: '1',
      PSMUX: 'outer',
      TMUX: '/tmp/s,1',
      SHELL: '/bin/bash',
      SHELLS: '/etc/shells',
      NO_PROXY: 'localhost',
      X_NO_PROXY_EXTRA: 'x',
      KEEP: '1',
    })
    assert.deepEqual(applyUnsetEnv(base(), ['PSMUX_*', 'PSMUX', 'NO_PROXY'], 'linux'), {
      PATH: '/usr/bin',
      Path: 'C:\\Windows',
      psmux_latency_log: '1',
      TMUX: '/tmp/s,1',
      SHELL: '/bin/bash',
      SHELLS: '/etc/shells',
      X_NO_PROXY_EXTRA: 'x',
      KEEP: '1',
    })

    // No-op pass-through (same reference) and regex metacharacters are never interpreted as regex.
    const untouched = base()
    assert.equal(applyUnsetEnv(untouched, undefined, 'linux'), untouched)
    assert.equal(applyUnsetEnv(untouched, [], 'linux'), untouched)
    assert.deepEqual(applyUnsetEnv(base(), ['PSMUX_CC_DEBUG|TMUX', 'PSMUX_CC.DEBUG'], 'linux'), base())
  })

  test('validateScanTreeOptions and createKeyedMutex behave consistently', async () => {
    const ok = validateScanTreeOptions('/repo', { ignoreDirs: ['dist'], extensions: ['.ts'], maxEntries: 100 })
    assert.equal(ok.ok, true)
    if (ok.ok) {
      assert.equal(ok.value.rootPath, '/repo')
      assert.deepEqual(ok.value.ignoreDirs, ['dist'])
      assert.deepEqual(ok.value.extensions, ['.ts'])
      assert.equal(ok.value.ignoreHidden, true)
      assert.equal(ok.value.maxEntries, 100)
    }

    const bad = validateScanTreeOptions('/repo\u0000', {})
    assert.equal(bad.ok, false)

    const unknownKey = validateScanTreeOptions(
      '/repo',
      { path: '/repo', bogus: true },
      { label: 'envScanTree', rootFieldName: 'path', rejectUnknownKeys: true },
    )
    assert.equal(unknownKey.ok, false)
    if (!unknownKey.ok) assert.match(unknownKey.message, /unknown field/)

    const mutex = createKeyedMutex<number>()
    const order: string[] = []
    await Promise.all([
      mutex.run(1, async () => {
        order.push('a-start')
        await new Promise((r) => setTimeout(r, 10))
        order.push('a-end')
      }),
      mutex.run(1, async () => {
        order.push('b-start')
        order.push('b-end')
      }),
    ])
    assert.deepEqual(order, ['a-start', 'a-end', 'b-start', 'b-end'])

    await assert.rejects(
      () =>
        mutex.run(2, async () => {
          throw new Error('boom')
        }),
      /boom/,
    )
    const afterError = await mutex.run(2, async () => 'recovered')
    assert.equal(afterError, 'recovered')
  })
})
