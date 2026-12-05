/**
 * Binary framing codec for `/ws/node-pipe`: 5-byte header `[1-byte type][4-byte uint32BE length][payload]`.
 *
 * Frame types:
 * - `0x01` stdin (Hub -> Node)
 * - `0x02` stdin_eof (Hub -> Node, length MUST be 0)
 * - `0x03` stdout (Node -> Hub)
 * - `0x04` stderr (Node -> Hub)
 * - `0x05` kill (Hub -> Node, UTF-8 JSON `{ signal? }`)
 * - `0x06` exit (Node -> Hub, UTF-8 JSON `{ exitCode, signal, spawnError? }`)
 *
 * Payload length is strictly capped at 256 KiB (`NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES`). Any unknown
 * type, oversize length, or non-zero `stdin_eof` payload throws `HelmxError('node_pipe_protocol_error')`.
 */
import {
  HelmxError,
  NODE_PIPE_FRAME,
  NODE_PIPE_FRAME_HEADER_BYTES,
  NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES,
  type NodePipeFrameType,
} from '@helmx/protocol'

export interface DecodedPipeFrame {
  readonly type: NodePipeFrameType
  readonly payload: Buffer
}

const VALID_FRAME_TYPES = new Set<number>(Object.values(NODE_PIPE_FRAME))

export function isValidPipeFrameType(value: number): value is NodePipeFrameType {
  return VALID_FRAME_TYPES.has(value)
}

function protocolError(message: string, details?: Record<string, unknown>): HelmxError {
  return new HelmxError('node_pipe_protocol_error', message, 502, details)
}

/** Encode a single 5-byte-header pipe frame. Rejects invalid types, oversize payloads, or non-empty `stdin_eof`. */
export function encodePipeFrame(
  type: NodePipeFrameType,
  payload?: Uint8Array,
  maxPayloadBytes = NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES,
): Buffer {
  if (!isValidPipeFrameType(type)) {
    const raw = type as number
    throw protocolError(`unknown pipe frame type 0x${raw.toString(16)}`, { type: raw })
  }
  const len = payload === undefined ? 0 : payload.byteLength
  if (len > maxPayloadBytes) {
    throw protocolError(
      `pipe frame payload exceeds ${maxPayloadBytes}-byte limit (got ${len})`,
      { type, length: len, maxPayloadBytes },
    )
  }
  if (type === NODE_PIPE_FRAME.STDIN_EOF && len !== 0) {
    throw protocolError(`stdin_eof frame must have zero payload length (got ${len})`, { type, length: len })
  }
  const frame = Buffer.allocUnsafe(NODE_PIPE_FRAME_HEADER_BYTES + len)
  frame[0] = type
  frame.writeUInt32BE(len, 1)
  if (len > 0 && payload !== undefined) {
    Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).copy(
      frame,
      NODE_PIPE_FRAME_HEADER_BYTES,
    )
  }
  return frame
}

/** Split an arbitrary byte buffer into one or more valid data frames, each bounded by `maxPayloadBytes`. */
export function encodePipeFramesChunked(
  type:
    | typeof NODE_PIPE_FRAME.STDIN
    | typeof NODE_PIPE_FRAME.STDOUT
    | typeof NODE_PIPE_FRAME.STDERR,
  data: Uint8Array,
  maxPayloadBytes = NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES,
): Buffer[] {
  if (data.byteLength === 0) return []
  if (data.byteLength <= maxPayloadBytes) {
    return [encodePipeFrame(type, data, maxPayloadBytes)]
  }
  const frames: Buffer[] = []
  for (let offset = 0; offset < data.byteLength; offset += maxPayloadBytes) {
    const end = Math.min(offset + maxPayloadBytes, data.byteLength)
    frames.push(encodePipeFrame(type, data.subarray(offset, end), maxPayloadBytes))
  }
  return frames
}

/**
 * Stateful streaming decoder for 5-byte pipe frames.
 * Handles arbitrary chunk splits (down to 1 byte) and coalesced frames without O(N^2) concatenation.
 * Once a protocol error is encountered, the decoder enters a terminal failed state.
 */
export class PipeFrameDecoder {
  readonly #maxPayloadBytes: number
  readonly #headerBuf = Buffer.alloc(NODE_PIPE_FRAME_HEADER_BYTES)
  #headerFilled = 0
  #state: 'header' | 'payload' | 'failed' = 'header'
  #frameType: NodePipeFrameType = NODE_PIPE_FRAME.STDIN
  #payloadBuf: Buffer | undefined
  #payloadLength = 0
  #payloadFilled = 0

  constructor(maxPayloadBytes = NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES) {
    this.#maxPayloadBytes = maxPayloadBytes
  }

  /** Whether partial frame bytes remain buffered awaiting more input. */
  hasIncompleteFrame(): boolean {
    return this.#headerFilled > 0 || this.#state === 'payload'
  }

  /** Feed an incoming byte chunk and return all complete frames decoded from it. */
  push(chunk: Uint8Array): DecodedPipeFrame[] {
    if (this.#state === 'failed') {
      throw protocolError('pipe frame decoder already failed on previous protocol violation')
    }
    const input = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    const frames: DecodedPipeFrame[] = []
    let offset = 0

    while (offset < input.length) {
      if (this.#state === 'header') {
        const needed = NODE_PIPE_FRAME_HEADER_BYTES - this.#headerFilled
        const take = Math.min(needed, input.length - offset)
        input.copy(this.#headerBuf, this.#headerFilled, offset, offset + take)
        this.#headerFilled += take
        offset += take

        if (this.#headerFilled < NODE_PIPE_FRAME_HEADER_BYTES) break

        const rawType = this.#headerBuf[0]!
        const length = this.#headerBuf.readUInt32BE(1)
        if (!isValidPipeFrameType(rawType)) {
          this.#state = 'failed'
          throw protocolError(`unknown pipe frame type 0x${rawType.toString(16)}`, { type: rawType })
        }
        if (length > this.#maxPayloadBytes) {
          this.#state = 'failed'
          throw protocolError(
            `pipe frame payload exceeds ${this.#maxPayloadBytes}-byte limit (got ${length})`,
            { type: rawType, length, maxPayloadBytes: this.#maxPayloadBytes },
          )
        }
        if (rawType === NODE_PIPE_FRAME.STDIN_EOF && length !== 0) {
          this.#state = 'failed'
          throw protocolError(`stdin_eof frame must have zero payload length (got ${length})`, {
            type: rawType,
            length,
          })
        }
        if (length === 0) {
          frames.push({ type: rawType, payload: Buffer.alloc(0) })
          this.#headerFilled = 0
          continue
        }
        this.#frameType = rawType
        this.#payloadLength = length
        this.#payloadBuf = Buffer.allocUnsafe(length)
        this.#payloadFilled = 0
        this.#state = 'payload'
      } else {
        const needed = this.#payloadLength - this.#payloadFilled
        const take = Math.min(needed, input.length - offset)
        input.copy(this.#payloadBuf!, this.#payloadFilled, offset, offset + take)
        this.#payloadFilled += take
        offset += take

        if (this.#payloadFilled === this.#payloadLength) {
          frames.push({ type: this.#frameType, payload: this.#payloadBuf! })
          this.#payloadBuf = undefined
          this.#payloadLength = 0
          this.#payloadFilled = 0
          this.#headerFilled = 0
          this.#state = 'header'
        }
      }
    }

    return frames
  }
}
