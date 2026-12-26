import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { describe, test } from 'vitest'
import { HelmxError, NODE_PIPE_FRAME, NODE_PIPE_FRAME_HEADER_BYTES, NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES as MAX } from '@helmx/protocol'
import {
  applyUnsetEnv, createKeyedMutex, decodeWsRawData, encodePipeFrame,
  encodePipeFramesChunked, isValidPipeFrameType, normalizePipeProcessInput,
  PipeFrameDecoder, validateScanTreeOptions,
} from '../src/index.js'

const isPipeProtoErr = (err: unknown) => err instanceof HelmxError && err.code === 'node_pipe_protocol_error'
const isInvalidErr = (err: unknown) => (err as { code?: string })?.code === 'invalid'

describe('env-io shared pipe framing, WS raw-data decode, and input validators', () => {
  test('pipe spawn reports EMFILE through the child error event even without stdio', (t) => {
    if (process.platform === 'win32') return t.skip('requires POSIX descriptor limits')
    // Exhaust descriptors only in the probe, so a stray child error also fails its exit status.
    const dist = process.env.VITEST_USE_DIST === '1'
    const transport = new URL(dist ? '../dist/pipe-transport.js' : '../src/pipe-transport.ts', import.meta.url)
    const probe = `
      import assert from 'node:assert/strict'
      import { once } from 'node:events'
      import { openSync, closeSync } from 'node:fs'
      import { spawnPipeChild } from ${JSON.stringify(transport.href)}
      const fds = []
      try {
        assert.throws(() => { while (fds.length < 64) fds.push(openSync('/dev/null', 'r')) }, { code: 'EMFILE' })
        const child = spawnPipeChild({ command: process.execPath, args: ['-v'], cwd: process.cwd() }, {})
        await assert.rejects(once(child, 'spawn'), { code: 'EMFILE' })
      } finally { fds.forEach(closeSync) }
    `
    execFileSync('sh', ['-c', 'ulimit -n 64 && exec "$@"', 'sh', process.execPath,
      ...(dist ? [] : ['--import', import.meta.resolve('tsx')]), '--input-type=module', '-e', probe])
  })

  test('encodes and decodes 5-byte pipe frames across arbitrary 1-byte chunk splits', () => {
    const eof = { type: NODE_PIPE_FRAME.STDIN_EOF, payload: Buffer.alloc(0) }
    const exit = { type: NODE_PIPE_FRAME.EXIT, payload: Buffer.from('{"exitCode":0,"signal":null}') }
    const inputs = [
      { type: NODE_PIPE_FRAME.STDIN, payload: Buffer.from('hello 中文\x00world') },
      eof,
      { type: NODE_PIPE_FRAME.STDOUT, payload: Buffer.from([0, 1, 0xfe, 0xff]) },
      { type: NODE_PIPE_FRAME.STDERR, payload: Buffer.from('stderr line\n') },
      { type: NODE_PIPE_FRAME.KILL, payload: Buffer.from('{"signal":"SIGTERM"}') },
      exit,
    ]
    for (const item of inputs) assert.equal(isValidPipeFrameType(item.type), true)
    for (const type of [0x7f, 0x99]) assert.equal(isValidPipeFrameType(type), false)
    const basic = [{ type: NODE_PIPE_FRAME.STDIN, payload: Buffer.from('hello') }, eof, exit]
    for (const [expected, split] of [[basic, true], [inputs, false]] as const) {
      const combined = Buffer.concat(expected.map(({ type, payload }) => encodePipeFrame(type, payload)))
      const size = split ? 1 : combined.length
      const decoder = new PipeFrameDecoder()
      const decoded = []
      for (let i = 0; i < combined.length; i += size) decoded.push(...decoder.push(combined.subarray(i, i + size)))
      assert.equal(decoder.hasIncompleteFrame(), false)
      assert.deepEqual(decoded, expected)
    }
    assert.deepEqual(encodePipeFrame(NODE_PIPE_FRAME.STDIN_EOF), encodePipeFrame(NODE_PIPE_FRAME.STDIN_EOF, Buffer.alloc(0)))
  })

  test('chunks large buffers and rejects protocol violations with HelmxError code node_pipe_protocol_error', () => {
    assert.deepEqual(encodePipeFramesChunked(NODE_PIPE_FRAME.STDOUT, Buffer.alloc(0), 4), [])
    assert.equal(encodePipeFramesChunked(NODE_PIPE_FRAME.STDOUT, Buffer.alloc(10, 0x61), 4).length, 3)

    const data = Buffer.allocUnsafe(MAX * 2 + 123)
    for (let i = 0; i < data.length; i++) data[i] = i & 0xff
    const frames = encodePipeFramesChunked(NODE_PIPE_FRAME.STDOUT, data)
    assert.deepEqual(frames.map((f) => f.length - NODE_PIPE_FRAME_HEADER_BYTES), [MAX, MAX, 123])
    assert.deepEqual(Buffer.concat(new PipeFrameDecoder().push(Buffer.concat(frames)).map((f) => f.payload)), data)

    const badHeader = Buffer.from([NODE_PIPE_FRAME.STDOUT, 0, 0, 0, 0])
    badHeader.writeUInt32BE(MAX + 1, 1)
    assert.throws(() => new PipeFrameDecoder().push(badHeader), isPipeProtoErr)
    assert.throws(() => encodePipeFrame(NODE_PIPE_FRAME.STDIN, Buffer.alloc(MAX + 1)), isPipeProtoErr)
    assert.throws(() => encodePipeFrame(0x09 as never, Buffer.alloc(0)), isPipeProtoErr)
    assert.throws(() => encodePipeFrame(NODE_PIPE_FRAME.STDIN_EOF, Buffer.from('x')), isPipeProtoErr)
    assert.throws(() => encodePipeFrame(NODE_PIPE_FRAME.STDIN, Buffer.alloc(5), 4), isPipeProtoErr)

    const broken = new PipeFrameDecoder(4)
    assert.throws(() => broken.push(Buffer.from([0x99, 0, 0, 0, 0])), isPipeProtoErr)
    assert.throws(() => broken.push(Buffer.from([NODE_PIPE_FRAME.STDIN_EOF, 0, 0, 0, 0])), isPipeProtoErr)
    assert.throws(() => new PipeFrameDecoder(4).push(Buffer.from([NODE_PIPE_FRAME.STDOUT, 0, 0, 0, 5])), isPipeProtoErr)
    assert.throws(() => new PipeFrameDecoder(4).push(Buffer.from([NODE_PIPE_FRAME.STDIN_EOF, 0, 0, 0, 1])), isPipeProtoErr)
  })

  test('decodeWsRawData handles string, Buffer, Buffer[], ArrayBuffer, TypedArray and enforces maxBytes', () => {
    for (const [input, maxBytes, expected] of [
      ['abc', 4, 'abc'], [Buffer.from('hello'), 5, 'hello'], [[Buffer.from('ab'), Buffer.from('cd')], 4, 'abcd'],
      [new Uint8Array([0x78, 0x79]), 4, 'xy'], [new Uint8Array([0x6f, 0x6b]).buffer, 4, 'ok'],
    ] as const) {
      assert.equal(decodeWsRawData(input, maxBytes), expected)
    }
    for (const bad of ['12345', [Buffer.from('123'), Buffer.from('45')], 42]) {
      assert.throws(() => decodeWsRawData(bad, 4), isInvalidErr)
    }
  })

  test('normalizePipeProcessInput validates both Hub (no pipeId) and Node (requirePipeId) inputs', () => {
    const hubOk = normalizePipeProcessInput(
      { command: 'cat', args: ['-n'], cwd: '/workspace', env: { FOO: 'bar' }, detached: true, timeoutMs: 2500.9 },
      { label: 'openPipeProcess' },
    )
    assert.ok(hubOk.ok)
    assert.deepEqual(
      { pipeId: hubOk.value.pipeId, command: hubOk.value.command, args: hubOk.value.args, env: hubOk.value.env, detached: hubOk.value.detached, detachable: hubOk.value.detachable, timeoutMs: hubOk.value.timeoutMs },
      { pipeId: undefined, command: 'cat', args: ['-n'], env: { FOO: 'bar' }, detached: true, detachable: false, timeoutMs: 2500 },
    )

    const nodeOk = normalizePipeProcessInput({ pipeId: 'p-1', command: 'cat', cwd: '/workspace' }, { label: 'nodePipeOpen', requirePipeId: true })
    assert.ok(nodeOk.ok && nodeOk.value.pipeId === 'p-1')
    assert.equal(normalizePipeProcessInput({ command: 'cat', cwd: '/workspace' }, { label: 'nodePipeOpen', requirePipeId: true }).ok, false)

    const unknownField = normalizePipeProcessInput({ command: 'cat', cwd: '/workspace', extra: 1 }, { label: 'openPipeProcess' })
    assert.ok(!unknownField.ok && /unknown field/.test(unknownField.message))
    assert.deepEqual(unknownField.details, { key: 'extra' })
    assert.equal(normalizePipeProcessInput({ command: 'cat', cwd: '/workspace', env: { 'BAD=KEY': '1' } }, { label: 'openPipeProcess' }).ok, false)
  })

  test('normalizePipeProcessInput validates and normalizes unsetEnv (exact keys, * globs, dedupe, 64 cap)', () => {
    const ok = normalizePipeProcessInput({
      command: 'psmux', cwd: 'C:\\', env: { PSMUX_DATA_DIR: 'C:\\data' },
      unsetEnv: ['PSMUX_*_DEBUG', 'TMUX', 'PSMUX', 'SHELL', 'TMUX', 'PSMUX_*', 'NO_PROXY*', 'X_NO_PROXY_*', 'A*_B', 'PSMUX_*_DEBUG*'],
    }, { label: 'openPipeProcess' })
    assert.ok(ok.ok)
    assert.deepEqual(ok.value.unsetEnv, ['PSMUX_*_DEBUG', 'TMUX', 'PSMUX', 'SHELL', 'PSMUX_*', 'NO_PROXY*', 'X_NO_PROXY_*', 'A*_B', 'PSMUX_*_DEBUG*'])
    assert.deepEqual(ok.value.env, { PSMUX_DATA_DIR: 'C:\\data' })

    for (const input of [{ command: 'cat', cwd: '/workspace' }, { command: 'cat', cwd: '/workspace', unsetEnv: [] }]) {
      const r = normalizePipeProcessInput(input)
      assert.ok(r.ok && r.value.unsetEnv === undefined)
    }

    const rejects: Array<[unknown, RegExp]> = [
      ['TMUX', /unsetEnv must be an array/], [{ 0: 'TMUX' }, /unsetEnv must be an array/],
      [['TMUX', 'PSMUX_=X'], /unsetEnv\[1\] must be a non-empty env key name/],
      [['TMUX', ''], /unsetEnv\[1\] must be a non-empty env key name/],
      ...[
        '*', '**', 'A**', 'A**_B', '*_DEBUG', '1TMUX', 'TMUX\u0000', 'TM UX', 'A.B', 'A|B', 'X'.repeat(65), 42,
      ].map((bad): [unknown, RegExp] => [[bad], /unsetEnv\[0\] must be a non-empty env key name/]),
      [Array.from({ length: 65 }, (_, i) => `K${i}`), /unsetEnv accepts at most 64 entries/],
    ]
    for (const [unsetEnv, expected] of rejects) {
      const res = normalizePipeProcessInput({ command: 'cat', cwd: '/workspace', unsetEnv }, { label: 'nodePipeOpen' })
      assert.ok(!res.ok && expected.test(res.message), `should reject ${JSON.stringify(unsetEnv)}`)
    }

    const atCap = normalizePipeProcessInput({ command: 'cat', cwd: '/workspace', unsetEnv: [...Array.from({ length: 63 }, (_, i) => `K${i}`), 'X'.repeat(64)] })
    assert.ok(atCap.ok && atCap.value.unsetEnv?.length === 64)
    const nodeUnset = normalizePipeProcessInput({ pipeId: 'p-1', command: 'cat', cwd: '/workspace', unsetEnv: ['SHELL'] }, { label: 'nodePipeOpen', requirePipeId: true })
    assert.ok(nodeUnset.ok)
    assert.deepEqual(nodeUnset.value.unsetEnv, ['SHELL'])
  })

  test('applyUnsetEnv removes exact keys and * glob matches with win32 case-insensitivity, preserving the rest', () => {
    const base = (): Record<string, string> => ({
      PATH: '/usr/bin', Path: 'C:\\Windows', PSMUX_CC_DEBUG: '1', psmux_latency_log: '1',
      PSMUX: 'outer', TMUX: '/tmp/s,1', SHELL: '/bin/bash', SHELLS: '/etc/shells',
      NO_PROXY: 'localhost', X_NO_PROXY_EXTRA: 'x', KEEP: '1',
    })
    const pick = (omit: string[]) => Object.fromEntries(Object.entries(base()).filter(([k]) => !omit.includes(k)))

    assert.deepEqual(applyUnsetEnv(base(), ['PSMUX_*_DEBUG', 'TMUX', 'PSMUX', 'SHELL'], 'linux'), pick(['PSMUX_CC_DEBUG', 'TMUX', 'PSMUX', 'SHELL']))
    assert.deepEqual(applyUnsetEnv(base(), ['psmux_*_debug', 'tmux', 'Psmux', 'shell', 'PSMUX_LATENCY_*'], 'win32'), pick(['PSMUX_CC_DEBUG', 'psmux_latency_log', 'TMUX', 'PSMUX', 'SHELL']))
    assert.deepEqual(applyUnsetEnv(base(), ['P*_DEBUG', 'NO_PROXY*', 'X_*_EXTRA', 'PSMUX*', 'S*'], 'win32'), { PATH: '/usr/bin', Path: 'C:\\Windows', TMUX: '/tmp/s,1', KEEP: '1' })

    const infixTrailing = applyUnsetEnv({ ...base(), PSMUX_CC_DEBUG2: 'x', PSMUX_CC_LOG: 'y' }, ['PSMUX_*_DEBUG*'], 'linux')
    assert.deepEqual(Object.keys(infixTrailing).filter((k) => k.startsWith('PSMUX')), ['PSMUX', 'PSMUX_CC_LOG'])
    assert.deepEqual(applyUnsetEnv(base(), ['PSMUX_*', 'no_proxy*'], 'linux'), pick(['PSMUX_CC_DEBUG']))
    assert.deepEqual(applyUnsetEnv(base(), ['PSMUX_*', 'PSMUX', 'NO_PROXY'], 'linux'), pick(['PSMUX_CC_DEBUG', 'PSMUX', 'NO_PROXY']))

    const untouched = base()
    assert.equal(applyUnsetEnv(untouched, undefined, 'linux'), untouched)
    assert.equal(applyUnsetEnv(untouched, [], 'linux'), untouched)
    assert.deepEqual(applyUnsetEnv(base(), ['PSMUX_CC_DEBUG|TMUX', 'PSMUX_CC.DEBUG'], 'linux'), base())
  })

  test('validateScanTreeOptions and createKeyedMutex behave consistently', async () => {
    const ok = validateScanTreeOptions('/repo', { ignoreDirs: ['dist'], extensions: ['.ts'], maxEntries: 100 })
    assert.ok(ok.ok)
    assert.deepEqual(
      { rootPath: ok.value.rootPath, ignoreDirs: ok.value.ignoreDirs, extensions: ok.value.extensions, ignoreHidden: ok.value.ignoreHidden, maxEntries: ok.value.maxEntries },
      { rootPath: '/repo', ignoreDirs: ['dist'], extensions: ['.ts'], ignoreHidden: true, maxEntries: 100 },
    )
    assert.equal(validateScanTreeOptions('/repo\u0000', {}).ok, false)
    const unknownKey = validateScanTreeOptions('/repo', { path: '/repo', bogus: true }, { label: 'envScanTree', rootFieldName: 'path', rejectUnknownKeys: true })
    assert.ok(!unknownKey.ok && /unknown field/.test(unknownKey.message))

    const mutex = createKeyedMutex<number>()
    const order: string[] = []
    await Promise.all([
      mutex.run(1, async () => { order.push('a-start'); await new Promise((r) => setTimeout(r, 10)); order.push('a-end') }),
      mutex.run(1, async () => { order.push('b-start', 'b-end') }),
    ])
    assert.deepEqual(order, ['a-start', 'a-end', 'b-start', 'b-end'])
    await assert.rejects(() => mutex.run(2, async () => { throw new Error('boom') }), /boom/)
    assert.equal(await mutex.run(2, async () => 'recovered'), 'recovered')
  })
})
