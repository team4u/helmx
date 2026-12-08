import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { HelmxError, NODE_PIPE_FRAME } from '@helmx/protocol'
import {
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
