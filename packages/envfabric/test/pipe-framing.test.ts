/**
 * Unit tests for `/ws/node-pipe` 5-byte binary framing codec (`PipeFrameDecoder`, `encodePipeFrame`,
 * `encodePipeFramesChunked`):
 * - Roundtrip for all 6 frame types (`0x01`–`0x06`), including empty `stdin_eof`, NUL bytes, and UTF-8;
 * - Arbitrary chunk splits (down to 1 byte at a time) and coalesced multi-frame buffers;
 * - Automatic chunking of payloads exceeding 256 KiB (`NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES`);
 * - Protocol violation rejections (`HelmxError('node_pipe_protocol_error')`) on unknown tag,
 *   oversize payload (`> 256 KiB`), non-zero `stdin_eof`, and terminal failed decoder state.
 */
import test from 'node:test'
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
} from '../src/pipe-framing.js'

test('encodePipeFrame + PipeFrameDecoder roundtrips all frame types and binary payloads', { timeout: 60_000 }, () => {
  const inputs = [
    { type: NODE_PIPE_FRAME.STDIN, payload: Buffer.from('hello 中文\x00world', 'utf8') },
    { type: NODE_PIPE_FRAME.STDIN_EOF, payload: Buffer.alloc(0) },
    { type: NODE_PIPE_FRAME.STDOUT, payload: Buffer.from([0x00, 0x01, 0xfe, 0xff]) },
    { type: NODE_PIPE_FRAME.STDERR, payload: Buffer.from('stderr line\n', 'utf8') },
    { type: NODE_PIPE_FRAME.KILL, payload: Buffer.from(JSON.stringify({ signal: 'SIGTERM' }), 'utf8') },
    { type: NODE_PIPE_FRAME.EXIT, payload: Buffer.from(JSON.stringify({ exitCode: 0, signal: null }), 'utf8') },
  ] as const

  const encoded = Buffer.concat(inputs.map((item) => encodePipeFrame(item.type, item.payload)))
  const decoder = new PipeFrameDecoder()
  const decoded = decoder.push(encoded)

  assert.equal(decoder.hasIncompleteFrame(), false)
  assert.equal(decoded.length, inputs.length)
  for (let i = 0; i < inputs.length; i++) {
    assert.equal(decoded[i]!.type, inputs[i]!.type)
    assert.deepEqual(decoded[i]!.payload, inputs[i]!.payload)
  }
})

test('PipeFrameDecoder reassembles frames split byte-by-byte and at arbitrary boundaries', { timeout: 60_000 }, () => {
  const f1 = encodePipeFrame(NODE_PIPE_FRAME.STDOUT, Buffer.from('alpha-β-1', 'utf8'))
  const f2 = encodePipeFrame(NODE_PIPE_FRAME.STDIN_EOF)
  const f3 = encodePipeFrame(NODE_PIPE_FRAME.STDERR, Buffer.from('gamma-γ-3', 'utf8'))
  const wire = Buffer.concat([f1, f2, f3])

  // 1-byte at a time
  const decoder1 = new PipeFrameDecoder()
  const out1 = []
  for (let i = 0; i < wire.length; i++) {
    out1.push(...decoder1.push(wire.subarray(i, i + 1)))
  }
  assert.equal(decoder1.hasIncompleteFrame(), false)
  assert.equal(out1.length, 3)
  assert.equal(out1[0]!.type, NODE_PIPE_FRAME.STDOUT)
  assert.equal(out1[0]!.payload.toString('utf8'), 'alpha-β-1')
  assert.equal(out1[1]!.type, NODE_PIPE_FRAME.STDIN_EOF)
  assert.equal(out1[1]!.payload.length, 0)
  assert.equal(out1[2]!.type, NODE_PIPE_FRAME.STDERR)
  assert.equal(out1[2]!.payload.toString('utf8'), 'gamma-γ-3')

  // Split mid-header (3 bytes) and mid-payload
  const decoder2 = new PipeFrameDecoder()
  const partA = decoder2.push(wire.subarray(0, 3))
  assert.equal(partA.length, 0)
  assert.equal(decoder2.hasIncompleteFrame(), true)
  const partB = decoder2.push(wire.subarray(3, 10))
  assert.equal(partB.length, 0)
  assert.equal(decoder2.hasIncompleteFrame(), true)
  const partC = decoder2.push(wire.subarray(10))
  assert.equal(partC.length, 3)
  assert.equal(decoder2.hasIncompleteFrame(), false)
})

test('encodePipeFramesChunked splits payloads > 256 KiB into exact bounded frames', { timeout: 60_000 }, () => {
  const totalBytes = NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES * 2 + 123
  const data = Buffer.allocUnsafe(totalBytes)
  for (let i = 0; i < totalBytes; i++) data[i] = i & 0xff

  const frames = encodePipeFramesChunked(NODE_PIPE_FRAME.STDOUT, data)
  assert.equal(frames.length, 3)
  assert.equal(frames[0]!.length, NODE_PIPE_FRAME_HEADER_BYTES + NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES)
  assert.equal(frames[1]!.length, NODE_PIPE_FRAME_HEADER_BYTES + NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES)
  assert.equal(frames[2]!.length, NODE_PIPE_FRAME_HEADER_BYTES + 123)

  const decoder = new PipeFrameDecoder()
  const decoded = decoder.push(Buffer.concat(frames))
  assert.equal(decoded.length, 3)
  const reassembled = Buffer.concat(decoded.map((f) => f.payload))
  assert.deepEqual(reassembled, data)
})

test('codec rejects unknown frame types, oversize payloads (> 256 KiB), and non-empty stdin_eof', { timeout: 60_000 }, () => {
  // Encoder rejects oversize
  assert.throws(
    () => encodePipeFrame(NODE_PIPE_FRAME.STDIN, Buffer.alloc(NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES + 1)),
    (err: unknown) => err instanceof HelmxError && err.code === 'node_pipe_protocol_error',
  )
  // Encoder rejects unknown type
  assert.throws(
    () => encodePipeFrame(0x09 as never, Buffer.alloc(0)),
    (err: unknown) => err instanceof HelmxError && err.code === 'node_pipe_protocol_error',
  )
  // Encoder rejects non-zero stdin_eof
  assert.throws(
    () => encodePipeFrame(NODE_PIPE_FRAME.STDIN_EOF, Buffer.from('x')),
    (err: unknown) => err instanceof HelmxError && err.code === 'node_pipe_protocol_error',
  )

  // Decoder rejects unknown type
  {
    const decoder = new PipeFrameDecoder()
    const badHeader = Buffer.alloc(5)
    badHeader[0] = 0x7f
    badHeader.writeUInt32BE(0, 1)
    assert.throws(
      () => decoder.push(badHeader),
      (err: unknown) => err instanceof HelmxError && err.code === 'node_pipe_protocol_error',
    )
    // Terminal failed state rejects subsequent valid bytes
    assert.throws(
      () => decoder.push(encodePipeFrame(NODE_PIPE_FRAME.STDIN_EOF)),
      (err: unknown) => err instanceof HelmxError && err.code === 'node_pipe_protocol_error',
    )
  }

  // Decoder rejects length > 256 KiB immediately upon header completion
  {
    const decoder = new PipeFrameDecoder()
    const oversizeHeader = Buffer.alloc(5)
    oversizeHeader[0] = NODE_PIPE_FRAME.STDOUT
    oversizeHeader.writeUInt32BE(NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES + 1, 1)
    assert.throws(
      () => decoder.push(oversizeHeader),
      (err: unknown) => err instanceof HelmxError && err.code === 'node_pipe_protocol_error',
    )
  }

  // Decoder rejects stdin_eof with non-zero length
  {
    const decoder = new PipeFrameDecoder()
    const badEof = Buffer.alloc(6)
    badEof[0] = NODE_PIPE_FRAME.STDIN_EOF
    badEof.writeUInt32BE(1, 1)
    badEof[5] = 0x41
    assert.throws(
      () => decoder.push(badEof),
      (err: unknown) => err instanceof HelmxError && err.code === 'node_pipe_protocol_error',
    )
  }
})
