/**
 * Shared binary framing codec for `/ws/node-pipe` (`[1B type][4B uint32BE length][payload]`),
 * bounded WebSocket `RawData` UTF-8 decoding, and strict `OpenPipeProcessInput` / `NodePipeOpenInput`
 * boundary validation (including the `unsetEnv` inherited-variable removal list) — single source of truth
 * shared by `@helmx/envfabric` and `@helmx/node`.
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

export function isValidPipeFrameType(value: number): value is NodePipeFrameType {
  return VALID_FRAME_TYPES.has(value);
}

function protocolError(message: string, details?: Record<string, unknown>): HelmxError {
  return new HelmxError('node_pipe_protocol_error', message, 502, details);
}

/** Encode a single 5-byte-header pipe frame. Rejects invalid types, oversize payloads, or non-empty `stdin_eof`. */
export function encodePipeFrame(
  type: NodePipeFrameType,
  payload?: Uint8Array,
  maxPayloadBytes = NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES,
): Buffer {
  if (!isValidPipeFrameType(type)) {
    const raw = type as number;
    throw protocolError(`unknown pipe frame type 0x${raw.toString(16)}`, { type: raw });
  }
  const len = payload === undefined ? 0 : payload.byteLength;
  if (len > maxPayloadBytes) {
    throw protocolError(`pipe frame payload exceeds ${maxPayloadBytes}-byte limit (got ${len})`, {
      type,
      length: len,
      maxPayloadBytes,
    });
  }
  if (type === NODE_PIPE_FRAME.STDIN_EOF && len !== 0) {
    throw protocolError(`stdin_eof frame must have zero payload length (got ${len})`, { type, length: len });
  }
  const frame = Buffer.allocUnsafe(NODE_PIPE_FRAME_HEADER_BYTES + len);
  frame[0] = type;
  frame.writeUInt32BE(len, 1);
  if (len > 0 && payload !== undefined) {
    Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).copy(frame, NODE_PIPE_FRAME_HEADER_BYTES);
  }
  return frame;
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
  if (data.byteLength === 0) return [];
  if (data.byteLength <= maxPayloadBytes) {
    return [encodePipeFrame(type, data, maxPayloadBytes)];
  }
  const frames: Buffer[] = [];
  for (let offset = 0; offset < data.byteLength; offset += maxPayloadBytes) {
    const end = Math.min(offset + maxPayloadBytes, data.byteLength);
    frames.push(encodePipeFrame(type, data.subarray(offset, end), maxPayloadBytes));
  }
  return frames;
}

/**
 * Stateful streaming decoder for 5-byte pipe frames.
 * Handles arbitrary chunk splits (down to 1 byte) and coalesced frames without O(N^2) concatenation.
 * Once a protocol error is encountered, enters a terminal failed state.
 */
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
    if (this.#state === 'failed') {
      throw protocolError('pipe frame decoder already failed on previous protocol violation');
    }
    const input = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const frames: DecodedPipeFrame[] = [];
    let offset = 0;

    while (offset < input.length) {
      if (this.#state === 'header') {
        const needed = NODE_PIPE_FRAME_HEADER_BYTES - this.#headerFilled;
        const take = Math.min(needed, input.length - offset);
        input.copy(this.#headerBuf, this.#headerFilled, offset, offset + take);
        this.#headerFilled += take;
        offset += take;
        if (this.#headerFilled < NODE_PIPE_FRAME_HEADER_BYTES) break;

        const rawType = this.#headerBuf[0]!;
        const length = this.#headerBuf.readUInt32BE(1);
        if (!isValidPipeFrameType(rawType)) {
          this.#state = 'failed';
          throw protocolError(`unknown pipe frame type 0x${rawType.toString(16)}`, { type: rawType });
        }
        if (length > this.#maxPayloadBytes) {
          this.#state = 'failed';
          throw protocolError(`pipe frame payload exceeds ${this.#maxPayloadBytes}-byte limit (got ${length})`, {
            type: rawType,
            length,
            maxPayloadBytes: this.#maxPayloadBytes,
          });
        }
        if (rawType === NODE_PIPE_FRAME.STDIN_EOF && length !== 0) {
          this.#state = 'failed';
          throw protocolError(`stdin_eof frame must have zero payload length (got ${length})`, {
            type: rawType,
            length,
          });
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
        const needed = this.#payloadLength - this.#payloadFilled;
        const take = Math.min(needed, input.length - offset);
        input.copy(this.#payloadBuf!, this.#payloadFilled, offset, offset + take);
        this.#payloadFilled += take;
        offset += take;
        if (this.#payloadFilled === this.#payloadLength) {
          frames.push({ type: this.#frameType, payload: this.#payloadBuf! });
          this.#payloadBuf = undefined;
          this.#payloadLength = 0;
          this.#payloadFilled = 0;
          this.#headerFilled = 0;
          this.#state = 'header';
        }
      }
    }
    return frames;
  }
}

/** Decode `ws` RawData (`string | Buffer | Buffer[] | ArrayBuffer | ArrayBufferView`) safely to UTF-8 with an optional byte cap. */
export function decodeWsRawData(raw: unknown, maxBytes?: number): string {
  const failLimit = (): never => {
    throw Object.assign(new Error(`frame exceeds ${maxBytes} byte limit`), { code: 'invalid' });
  };
  if (typeof raw === 'string') {
    if (maxBytes !== undefined && Buffer.byteLength(raw, 'utf8') > maxBytes) failLimit();
    return raw;
  }
  if (Buffer.isBuffer(raw)) {
    if (maxBytes !== undefined && raw.byteLength > maxBytes) failLimit();
    return raw.toString('utf8');
  }
  if (Array.isArray(raw)) {
    const buffers: Buffer[] = [];
    let totalBytes = 0;
    for (const part of raw) {
      let buf: Buffer;
      if (Buffer.isBuffer(part)) buf = part;
      else if (part instanceof ArrayBuffer) buf = Buffer.from(part);
      else if (ArrayBuffer.isView(part)) buf = Buffer.from(part.buffer, part.byteOffset, part.byteLength);
      else throw Object.assign(new Error('unsupported WebSocket frame fragment'), { code: 'invalid' });
      totalBytes += buf.byteLength;
      if (maxBytes !== undefined && totalBytes > maxBytes) failLimit();
      buffers.push(buf);
    }
    return Buffer.concat(buffers, totalBytes).toString('utf8');
  }
  if (raw instanceof ArrayBuffer) {
    if (maxBytes !== undefined && raw.byteLength > maxBytes) failLimit();
    return Buffer.from(raw).toString('utf8');
  }
  if (ArrayBuffer.isView(raw)) {
    if (maxBytes !== undefined && raw.byteLength > maxBytes) failLimit();
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8');
  }
  throw Object.assign(new Error('unsupported WebSocket frame payload'), { code: 'invalid' });
}

const DEFAULT_PIPE_TIMEOUT_MS = 15_000;
const MAX_STRING_ARG_CHARS = 4096;
/** Maximum number of `unsetEnv` entries accepted per pipe open. */
export const MAX_UNSET_ENV_ENTRIES = 64;
/**
 * Valid `unsetEnv` entry: starts with a letter or underscore, continues with letters / digits / underscores
 * and single `*` wildcards (at most 64 chars, at least one non-`*` character, no consecutive `**`).
 *
 * `*` may sit anywhere in the key (prefix / infix / suffix) because the terminal plugin's default removal
 * list itself needs an infix glob (`PSMUX_*_DEBUG`); each `*` matches any run of characters, so the design
 * doc's trailing-only `KEY*` form is a strict subset of this rule. Regex metacharacters other than `*` are
 * rejected, so there is no regex injection surface (matching escapes everything but `*`). Consecutive `**`
 * is rejected as a redundant spelling of `*`.
 */
const UNSET_ENV_ENTRY_PATTERN = /^[A-Za-z_][A-Za-z0-9_*]{0,63}$/;
const BASE_PIPE_KEYS = ['command', 'args', 'cwd', 'env', 'unsetEnv', 'detached', 'detachable', 'timeoutMs'] as const;

export interface NormalizedPipeProcessInput {
  readonly pipeId?: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>> | undefined;
  /** De-duplicated (order-preserving) inherited env names / `*` glob patterns to strip from the child env. */
  readonly unsetEnv: readonly string[] | undefined;
  readonly detached: boolean;
  readonly detachable: boolean;
  readonly timeoutMs: number;
}

/** Validate a single `unsetEnv` entry; returns `true` when acceptable. */
export function validateUnsetEnvEntry(entry: string): boolean {
  return UNSET_ENV_ENTRY_PATTERN.test(entry) && /[A-Za-z0-9_]/.test(entry) && !entry.includes('**');
}

export function normalizePipeProcessInput(
  raw: unknown,
  options: { label?: string; requirePipeId?: boolean; defaultTimeoutMs?: number } = {},
): { ok: true; value: NormalizedPipeProcessInput } | { ok: false; message: string; details?: Record<string, unknown> } {
  const label = options.label ?? 'openPipeProcess';
  const requirePipeId = options.requirePipeId === true;
  const defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_PIPE_TIMEOUT_MS;

  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, message: `${label} input must be a plain object` };
  }
  const record = raw as Record<string, unknown>;
  const allowedKeys = new Set<string>(requirePipeId ? ['pipeId', ...BASE_PIPE_KEYS] : BASE_PIPE_KEYS);
  const unknownFields = Object.keys(record).filter((k) => !allowedKeys.has(k));
  if (unknownFields.length > 0) {
    return {
      ok: false,
      message: `${label} rejects unknown field(s): ${unknownFields.join(', ')}`,
      details: { key: unknownFields[0] },
    };
  }
  let pipeId: string | undefined;
  if (requirePipeId) {
    const rawPipeId = record['pipeId'];
    if (typeof rawPipeId !== 'string' || rawPipeId.length === 0 || rawPipeId.length > 128) {
      return { ok: false, message: `${label} pipeId must be a string of 1..128 characters` };
    }
    pipeId = rawPipeId;
  }
  const command = record['command'];
  if (typeof command !== 'string' || command.length === 0 || command.length > MAX_STRING_ARG_CHARS || command.includes('\u0000')) {
    return { ok: false, message: `${label} command must be a non-empty string without NUL bytes (<= ${MAX_STRING_ARG_CHARS} chars)` };
  }
  const rawArgs = record['args'];
  const args: string[] = [];
  if (rawArgs !== undefined) {
    if (!Array.isArray(rawArgs)) return { ok: false, message: `${label} args must be an array of strings` };
    for (let i = 0; i < rawArgs.length; i += 1) {
      const item = rawArgs[i];
      if (typeof item !== 'string' || item.includes('\u0000')) {
        return { ok: false, message: `${label} args[${i}] must be a string without NUL bytes`, details: { index: i } };
      }
      args.push(item);
    }
  }
  const cwd = record['cwd'];
  if (typeof cwd !== 'string' || cwd.length === 0 || cwd.length > MAX_STRING_ARG_CHARS || cwd.includes('\u0000')) {
    return { ok: false, message: `${label} cwd must be a non-empty string without NUL bytes (<= ${MAX_STRING_ARG_CHARS} chars)` };
  }
  const rawEnv = record['env'];
  let env: Record<string, string> | undefined;
  if (rawEnv !== undefined) {
    if (rawEnv === null || typeof rawEnv !== 'object' || Array.isArray(rawEnv)) {
      return { ok: false, message: `${label} env must be a string map` };
    }
    env = {};
    for (const [k, v] of Object.entries(rawEnv as Record<string, unknown>)) {
      if (k.length === 0 || k.includes('=') || k.includes('\u0000')) {
        return { ok: false, message: `${label} env has invalid key ${JSON.stringify(k)}` };
      }
      if (typeof v !== 'string' || v.includes('\u0000')) {
        return { ok: false, message: `${label} env[${JSON.stringify(k)}] must be a string without NUL bytes` };
      }
      env[k] = v;
    }
  }
  const rawUnsetEnv = record['unsetEnv'];
  let unsetEnv: string[] | undefined;
  if (rawUnsetEnv !== undefined) {
    if (!Array.isArray(rawUnsetEnv)) {
      return { ok: false, message: `${label} unsetEnv must be an array of env key names or "*" glob patterns` };
    }
    if (rawUnsetEnv.length > MAX_UNSET_ENV_ENTRIES) {
      return {
        ok: false,
        message: `${label} unsetEnv accepts at most ${MAX_UNSET_ENV_ENTRIES} entries (got ${rawUnsetEnv.length})`,
      };
    }
    unsetEnv = [];
    for (let i = 0; i < rawUnsetEnv.length; i += 1) {
      const item = rawUnsetEnv[i];
      if (typeof item !== 'string' || !validateUnsetEnvEntry(item)) {
        return {
          ok: false,
          message: `${label} unsetEnv[${i}] must be a non-empty env key name or "*" glob pattern matching /^[A-Za-z_][A-Za-z0-9_*]{0,63}$/ with at least one non-"*" character`,
          details: { index: i },
        };
      }
      if (!unsetEnv.includes(item)) unsetEnv.push(item);
    }
    if (unsetEnv.length === 0) unsetEnv = undefined;
  }
  const detached = record['detached'];
  if (detached !== undefined && typeof detached !== 'boolean') {
    return { ok: false, message: `${label} detached must be a boolean` };
  }
  const detachable = record['detachable'];
  if (detachable !== undefined && typeof detachable !== 'boolean') {
    return { ok: false, message: `${label} detachable must be a boolean` };
  }
  const rawTimeout = record['timeoutMs'];
  if (rawTimeout !== undefined && (typeof rawTimeout !== 'number' || !Number.isFinite(rawTimeout) || rawTimeout <= 0)) {
    return { ok: false, message: `${label} timeoutMs must be a positive finite number` };
  }
  return {
    ok: true,
    value: {
      ...(pipeId !== undefined ? { pipeId } : {}),
      command,
      args,
      cwd,
      env,
      unsetEnv,
      detached: detached === true,
      detachable: detachable === true,
      timeoutMs: rawTimeout !== undefined ? Math.floor(rawTimeout) : defaultTimeoutMs,
    },
  };
}
