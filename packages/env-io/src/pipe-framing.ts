/**
 * Shared binary framing codec for `/ws/node-pipe`, bounded WebSocket `RawData` UTF-8 decoding,
 * and strict `OpenPipeProcessInput` / `NodePipeOpenInput` boundary validation.
 */
import {
  HelmxError,
  NODE_PIPE_FRAME,
  NODE_PIPE_FRAME_HEADER_BYTES,
  NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES,
  type NodePipeFrameType,
} from '@helmx/protocol';

export interface DecodedPipeFrame {
  readonly type: NodePipeFrameType;
  readonly payload: Buffer;
}

const VALID_FRAME_TYPES = new Set<number>(Object.values(NODE_PIPE_FRAME));
export const isValidPipeFrameType = (value: number): value is NodePipeFrameType => VALID_FRAME_TYPES.has(value);
const protocolError = (message: string, details?: Record<string, unknown>): HelmxError =>
  new HelmxError('node_pipe_protocol_error', message, 502, details);

function assertValidPipeHeader(type: number, length: number, maxPayloadBytes: number): asserts type is NodePipeFrameType {
  if (!isValidPipeFrameType(type)) throw protocolError(`unknown pipe frame type 0x${type.toString(16)}`, { type });
  if (length > maxPayloadBytes) {
    throw protocolError(`pipe frame payload exceeds ${maxPayloadBytes}-byte limit (got ${length})`, { type, length, maxPayloadBytes });
  }
  if (type === NODE_PIPE_FRAME.STDIN_EOF && length !== 0) {
    throw protocolError(`stdin_eof frame must have zero payload length (got ${length})`, { type, length });
  }
}

/** Encode a single 5-byte-header pipe frame. */
export function encodePipeFrame(
  type: NodePipeFrameType,
  payload?: Uint8Array,
  maxPayloadBytes = NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES,
): Buffer {
  const len = payload === undefined ? 0 : payload.byteLength;
  assertValidPipeHeader(type, len, maxPayloadBytes);
  const frame = Buffer.allocUnsafe(NODE_PIPE_FRAME_HEADER_BYTES + len);
  frame[0] = type;
  frame.writeUInt32BE(len, 1);
  if (len > 0 && payload !== undefined) {
    Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).copy(frame, NODE_PIPE_FRAME_HEADER_BYTES);
  }
  return frame;
}

/** Split an arbitrary byte buffer into one or more bounded data frames. */
export function encodePipeFramesChunked(
  type: typeof NODE_PIPE_FRAME.STDIN | typeof NODE_PIPE_FRAME.STDOUT | typeof NODE_PIPE_FRAME.STDERR,
  data: Uint8Array,
  maxPayloadBytes = NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES,
): Buffer[] {
  if (data.byteLength === 0) return [];
  if (data.byteLength <= maxPayloadBytes) return [encodePipeFrame(type, data, maxPayloadBytes)];
  const frames: Buffer[] = [];
  for (let offset = 0; offset < data.byteLength; offset += maxPayloadBytes) {
    frames.push(encodePipeFrame(type, data.subarray(offset, Math.min(offset + maxPayloadBytes, data.byteLength)), maxPayloadBytes));
  }
  return frames;
}

/** Stateful streaming decoder for 5-byte pipe frames; enters a terminal failed state on violation. */
export class PipeFrameDecoder {
  readonly #maxPayloadBytes: number;
  readonly #headerBuf = Buffer.alloc(NODE_PIPE_FRAME_HEADER_BYTES);
  #headerFilled = 0;
  #state: 'header' | 'payload' | 'failed' = 'header';
  #frameType: NodePipeFrameType = NODE_PIPE_FRAME.STDIN;
  #payloadBuf: Buffer | undefined;
  #payloadLength = 0;
  #payloadFilled = 0;

  constructor(maxPayloadBytes = NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES) {
    this.#maxPayloadBytes = maxPayloadBytes;
  }

  hasIncompleteFrame(): boolean {
    return this.#headerFilled > 0 || this.#state === 'payload';
  }

  push(chunk: Uint8Array): DecodedPipeFrame[] {
    if (this.#state === 'failed') throw protocolError('pipe frame decoder already failed on previous protocol violation');
    const input = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const frames: DecodedPipeFrame[] = [];
    let offset = 0;
    while (offset < input.length) {
      if (this.#state === 'header') {
        const take = Math.min(NODE_PIPE_FRAME_HEADER_BYTES - this.#headerFilled, input.length - offset);
        input.copy(this.#headerBuf, this.#headerFilled, offset, offset + take);
        this.#headerFilled += take;
        offset += take;
        if (this.#headerFilled < NODE_PIPE_FRAME_HEADER_BYTES) break;
        const rawType = this.#headerBuf[0]!;
        const length = this.#headerBuf.readUInt32BE(1);
        try {
          assertValidPipeHeader(rawType, length, this.#maxPayloadBytes);
        } catch (err) {
          this.#state = 'failed';
          throw err;
        }
        if (length === 0) {
          frames.push({ type: rawType, payload: Buffer.alloc(0) });
          this.#headerFilled = 0;
          continue;
        }
        this.#frameType = rawType;
        this.#payloadLength = length;
        this.#payloadBuf = Buffer.allocUnsafe(length);
        this.#payloadFilled = 0;
        this.#state = 'payload';
      } else {
        const take = Math.min(this.#payloadLength - this.#payloadFilled, input.length - offset);
        input.copy(this.#payloadBuf!, this.#payloadFilled, offset, offset + take);
        this.#payloadFilled += take;
        offset += take;
        if (this.#payloadFilled === this.#payloadLength) {
          frames.push({ type: this.#frameType, payload: this.#payloadBuf! });
          this.#payloadBuf = undefined;
          this.#payloadLength = this.#payloadFilled = this.#headerFilled = 0;
          this.#state = 'header';
        }
      }
    }
    return frames;
  }
}

function toBufferPart(part: unknown, errMsg: string): Buffer {
  if (Buffer.isBuffer(part)) return part;
  if (part instanceof ArrayBuffer) return Buffer.from(part);
  if (ArrayBuffer.isView(part)) return Buffer.from(part.buffer, part.byteOffset, part.byteLength);
  throw Object.assign(new Error(errMsg), { code: 'invalid' });
}

/** Decode `ws` RawData safely to UTF-8 with an optional byte cap. */
export function decodeWsRawData(raw: unknown, maxBytes?: number): string {
  const check = (n: number): void => {
    if (maxBytes !== undefined && n > maxBytes) {
      throw Object.assign(new Error(`frame exceeds ${maxBytes} byte limit`), { code: 'invalid' });
    }
  };
  if (typeof raw === 'string') { check(Buffer.byteLength(raw, 'utf8')); return raw; }
  if (Array.isArray(raw)) {
    const buffers: Buffer[] = [];
    let total = 0;
    for (const part of raw) {
      const buf = toBufferPart(part, 'unsupported WebSocket frame fragment');
      total += buf.byteLength;
      check(total);
      buffers.push(buf);
    }
    return Buffer.concat(buffers, total).toString('utf8');
  }
  const buf = toBufferPart(raw, 'unsupported WebSocket frame payload');
  check(buf.byteLength);
  return buf.toString('utf8');
}

const DEFAULT_PIPE_TIMEOUT_MS = 15_000;
const MAX_STRING_ARG_CHARS = 4096;
export const MAX_UNSET_ENV_ENTRIES = 64;
const UNSET_ENV_ENTRY_PATTERN = /^[A-Za-z_][A-Za-z0-9_*]{0,63}$/;
const BASE_PIPE_KEYS = ['command', 'args', 'cwd', 'env', 'unsetEnv', 'detached', 'detachable', 'timeoutMs'] as const;

export interface NormalizedPipeProcessInput {
  readonly pipeId?: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>> | undefined;
  readonly unsetEnv: readonly string[] | undefined;
  readonly detached: boolean;
  readonly detachable: boolean;
  readonly timeoutMs: number;
}

export const validateUnsetEnvEntry = (entry: string): boolean =>
  UNSET_ENV_ENTRY_PATTERN.test(entry) && /[A-Za-z0-9_]/.test(entry) && !entry.includes('**');

export function normalizePipeProcessInput(
  raw: unknown,
  options: { label?: string; requirePipeId?: boolean; defaultTimeoutMs?: number } = {},
): { ok: true; value: NormalizedPipeProcessInput } | { ok: false; message: string; details?: Record<string, unknown> } {
  const label = options.label ?? 'openPipeProcess';
  const requirePipeId = options.requirePipeId === true;
  const fail = (message: string, details?: Record<string, unknown>) => ({ ok: false as const, message, ...(details ? { details } : {}) });

  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return fail(`${label} input must be a plain object`);
  const record = raw as Record<string, unknown>;
  const allowedKeys = new Set<string>(requirePipeId ? ['pipeId', ...BASE_PIPE_KEYS] : BASE_PIPE_KEYS);
  const unknownFields = Object.keys(record).filter((k) => !allowedKeys.has(k));
  if (unknownFields.length > 0) return fail(`${label} rejects unknown field(s): ${unknownFields.join(', ')}`, { key: unknownFields[0] });

  let pipeId: string | undefined;
  if (requirePipeId) {
    if (typeof record['pipeId'] !== 'string' || record['pipeId'].length === 0 || record['pipeId'].length > 128) {
      return fail(`${label} pipeId must be a string of 1..128 characters`);
    }
    pipeId = record['pipeId'];
  }

  for (const field of ['command', 'cwd'] as const) {
    const val = record[field];
    if (typeof val !== 'string' || val.length === 0 || val.length > MAX_STRING_ARG_CHARS || val.includes('\u0000')) {
      return fail(`${label} ${field} must be a non-empty string without NUL bytes (<= ${MAX_STRING_ARG_CHARS} chars)`);
    }
  }
  const command = record['command'] as string;
  const cwd = record['cwd'] as string;

  const args: string[] = [];
  if (record['args'] !== undefined) {
    if (!Array.isArray(record['args'])) return fail(`${label} args must be an array of strings`);
    for (let i = 0; i < record['args'].length; i += 1) {
      const item = record['args'][i];
      if (typeof item !== 'string' || item.includes('\u0000')) return fail(`${label} args[${i}] must be a string without NUL bytes`, { index: i });
      args.push(item);
    }
  }

  let env: Record<string, string> | undefined;
  if (record['env'] !== undefined) {
    const rawEnv = record['env'];
    if (rawEnv === null || typeof rawEnv !== 'object' || Array.isArray(rawEnv)) return fail(`${label} env must be a string map`);
    env = {};
    for (const [k, v] of Object.entries(rawEnv as Record<string, unknown>)) {
      if (k.length === 0 || k.includes('=') || k.includes('\u0000')) return fail(`${label} env has invalid key ${JSON.stringify(k)}`);
      if (typeof v !== 'string' || v.includes('\u0000')) return fail(`${label} env[${JSON.stringify(k)}] must be a string without NUL bytes`);
      env[k] = v;
    }
  }

  let unsetEnv: string[] | undefined;
  if (record['unsetEnv'] !== undefined) {
    const rawUnset = record['unsetEnv'];
    if (!Array.isArray(rawUnset)) return fail(`${label} unsetEnv must be an array of env key names or "*" glob patterns`);
    if (rawUnset.length > MAX_UNSET_ENV_ENTRIES) return fail(`${label} unsetEnv accepts at most ${MAX_UNSET_ENV_ENTRIES} entries (got ${rawUnset.length})`);
    unsetEnv = [];
    for (let i = 0; i < rawUnset.length; i += 1) {
      const item = rawUnset[i];
      if (typeof item !== 'string' || !validateUnsetEnvEntry(item)) {
        return fail(`${label} unsetEnv[${i}] must be a non-empty env key name or "*" glob pattern matching /^[A-Za-z_][A-Za-z0-9_*]{0,63}$/ with at least one non-"*" character`, { index: i });
      }
      if (!unsetEnv.includes(item)) unsetEnv.push(item);
    }
    if (unsetEnv.length === 0) unsetEnv = undefined;
  }

  for (const flag of ['detached', 'detachable'] as const) {
    if (record[flag] !== undefined && typeof record[flag] !== 'boolean') return fail(`${label} ${flag} must be a boolean`);
  }
  const rawTimeout = record['timeoutMs'];
  if (rawTimeout !== undefined && (typeof rawTimeout !== 'number' || !Number.isFinite(rawTimeout) || rawTimeout <= 0)) {
    return fail(`${label} timeoutMs must be a positive finite number`);
  }

  return {
    ok: true,
    value: {
      ...(pipeId !== undefined ? { pipeId } : {}),
      command, args, cwd, env, unsetEnv,
      detached: record['detached'] === true,
      detachable: record['detachable'] === true,
      timeoutMs: rawTimeout !== undefined ? Math.floor(rawTimeout) : (options.defaultTimeoutMs ?? DEFAULT_PIPE_TIMEOUT_MS),
    },
  };
}
