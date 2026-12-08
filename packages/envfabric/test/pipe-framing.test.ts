/**
 * Regression tests for `@helmx/envfabric` public pipe framing re-exports (backed by `@helmx/env-io`):
 * verifies encode/decode roundtrip, 256 KiB chunking, and protocol violation rejections.
 */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import {
  HelmxError,
  NODE_PIPE_FRAME,
  NODE_PIPE_FRAME_HEADER_BYTES,
  NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES,
} from '@helmx/protocol'
import {
  PipeFrameDecoder,
  encodePipeFrame,
  encodePipeFramesChunked,
  isValidPipeFrameType,
} from '../src/index.js'

const isProtocolError = (err: unknown): boolean =>
  err instanceof HelmxError && err.code === 'node_pipe_protocol_error'

test('re-exported pipe framing codec roundtrips all 6 frame types and binary payloads', () => {
  const inputs = [
    { type: NODE_PIPE_FRAME.STDIN, payload: Buffer.from('hello 中文\x00world', 'utf8') },
    { type: NODE_PIPE_FRAME.STDIN_EOF, payload: Buffer.alloc(0) },
    { type: NODE_PIPE_FRAME.STDOUT, payload: Buffer.from([0x00, 0x01, 0xfe, 0xff]) },
    { type: NODE_PIPE_FRAME.STDERR, payload: Buffer.from('stderr line\n', 'utf8') },
    { type: NODE_PIPE_FRAME.KILL, payload: Buffer.from(JSON.stringify({ signal: 'SIGTERM' }), 'utf8') },
    { type: NODE_PIPE_FRAME.EXIT, payload: Buffer.from(JSON.stringify({ exitCode: 0, signal: null }), 'utf8') },
  ] as const

  for (const item of inputs) assert.equal(isValidPipeFrameType(item.type), true)
  assert.equal(isValidPipeFrameType(0x7f), false)

  const decoder = new PipeFrameDecoder()
  const decoded = decoder.push(Buffer.concat(inputs.map((item) => encodePipeFrame(item.type, item.payload))))

  assert.equal(decoder.hasIncompleteFrame(), false)
  assert.equal(decoded.length, inputs.length)
  for (let i = 0; i < inputs.length; i++) {
    assert.equal(decoded[i]!.type, inputs[i]!.type)
    assert.deepEqual(decoded[i]!.payload, inputs[i]!.payload)
  }
})

test('re-exported encodePipeFramesChunked splits payloads > 256 KiB and rejects protocol violations', () => {
  const totalBytes = NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES * 2 + 123
  const data = Buffer.allocUnsafe(totalBytes)
  for (let i = 0; i < totalBytes; i++) data[i] = i & 0xff

  const frames = encodePipeFramesChunked(NODE_PIPE_FRAME.STDOUT, data)
  assert.equal(frames.length, 3)
  assert.equal(frames[0]!.length, NODE_PIPE_FRAME_HEADER_BYTES + NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES)
  assert.equal(frames[2]!.length, NODE_PIPE_FRAME_HEADER_BYTES + 123)

  const decoder = new PipeFrameDecoder()
  const reassembled = Buffer.concat(decoder.push(Buffer.concat(frames)).map((f) => f.payload))
  assert.deepEqual(reassembled, data)

  assert.throws(() => encodePipeFrame(NODE_PIPE_FRAME.STDIN, Buffer.alloc(NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES + 1)), isProtocolError)
  assert.throws(() => encodePipeFrame(0x09 as never, Buffer.alloc(0)), isProtocolError)
  assert.throws(() => encodePipeFrame(NODE_PIPE_FRAME.STDIN_EOF, Buffer.from('x')), isProtocolError)

  const badHeader = Buffer.from([NODE_PIPE_FRAME.STDOUT, 0, 0, 0, 0])
  badHeader.writeUInt32BE(NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES + 1, 1)
  assert.throws(() => new PipeFrameDecoder().push(badHeader), isProtocolError)
})
