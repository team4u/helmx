/**
 * Reverse WebSocket pipe process client (`/ws/node-pipe`), 5-byte binary framing codec,
 * and bidirectional backpressure bridge to a spawned `ChildProcess`.
 *
 * Protocol invariants:
 * - Handshake: connects `/ws/node-pipe`, sends `{ pipeId, nodeId, token }`, and waits for
 *   `{ type: 'ok' }` BEFORE returning the WS `Duplex` (caller must not spawn until `ok`);
 * - Data phase: uses 5-byte header `[1-byte type][4-byte uint32BE length][payload]` with
 *   `NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES` (256 KiB) cap and `highWaterMark: 256 KiB` on the WS stream;
 * - Bidirectional backpressure: pauses `child.stdout`/`child.stderr` when `duplex.write()` returns
 *   `false` and resumes on `'drain'`; pauses `duplex` when `child.stdin.write()` returns `false`
 *   and resumes on `child.stdin` `'drain'`;
 * - Termination separation: `0x02 stdin_eof` calls `child.stdin.end()` only; `0x05 kill` signals
 *   the direct child PID; `0x06 exit` is sent after `stdout`/`stderr` finish (`child` `'close'`).
 */

import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Duplex } from 'node:stream';
import { WebSocket, createWebSocketStream } from 'ws';
import {
  NODE_PIPE_FRAME,
  NODE_PIPE_FRAME_HEADER_BYTES,
  NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES,
  type NodePipeExitPayload,
  type NodePipeFrameType,
} from '@helmx/protocol';
import { decodeWsRawData } from './env-rpc-shared.js';

const PIPE_CONNECT_TIMEOUT_MS = 10_000;
const PIPE_FIRST_FRAME_TIMEOUT_MS = 15_000;
const PIPE_FIRST_FRAME_MAX_BYTES = 64 * 1024;

const VALID_FRAME_TYPES = new Set<number>(Object.values(NODE_PIPE_FRAME));

export interface DecodedNodePipeFrame {
  readonly type: NodePipeFrameType;
  readonly payload: Buffer;
}

export function encodeNodePipeFrame(
  type: NodePipeFrameType,
  payload?: Uint8Array,
  maxPayloadBytes = NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES,
): Buffer {
  if (!VALID_FRAME_TYPES.has(type)) {
    const raw = type as number;
    throw Object.assign(new Error(`unknown pipe frame type 0x${raw.toString(16)}`), {
      code: 'node_pipe_protocol_error',
    });
  }
  const len = payload === undefined ? 0 : payload.byteLength;
  if (len > maxPayloadBytes) {
    throw Object.assign(new Error(`pipe frame payload exceeds ${maxPayloadBytes}-byte limit (got ${len})`), {
      code: 'node_pipe_protocol_error',
    });
  }
  if (type === NODE_PIPE_FRAME.STDIN_EOF && len !== 0) {
    throw Object.assign(new Error(`stdin_eof frame must have zero payload length (got ${len})`), {
      code: 'node_pipe_protocol_error',
    });
  }
  const frame = Buffer.allocUnsafe(NODE_PIPE_FRAME_HEADER_BYTES + len);
  frame[0] = type;
  frame.writeUInt32BE(len, 1);
  if (len > 0 && payload !== undefined) {
    Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).copy(
      frame,
      NODE_PIPE_FRAME_HEADER_BYTES,
    );
  }
  return frame;
}

export function encodeNodePipeFramesChunked(
  type:
    | typeof NODE_PIPE_FRAME.STDIN
    | typeof NODE_PIPE_FRAME.STDOUT
    | typeof NODE_PIPE_FRAME.STDERR,
  data: Uint8Array,
  maxPayloadBytes = NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES,
): Buffer[] {
  if (data.byteLength === 0) return [];
  if (data.byteLength <= maxPayloadBytes) {
    return [encodeNodePipeFrame(type, data, maxPayloadBytes)];
  }
  const frames: Buffer[] = [];
  for (let offset = 0; offset < data.byteLength; offset += maxPayloadBytes) {
    const end = Math.min(offset + maxPayloadBytes, data.byteLength);
    frames.push(encodeNodePipeFrame(type, data.subarray(offset, end), maxPayloadBytes));
  }
  return frames;
}

export class NodePipeFrameDecoder {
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

  push(chunk: Uint8Array): DecodedNodePipeFrame[] {
    if (this.#state === 'failed') {
      throw Object.assign(new Error('pipe frame decoder already failed on previous protocol violation'), {
        code: 'node_pipe_protocol_error',
      });
    }
    const input = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const frames: DecodedNodePipeFrame[] = [];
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
        if (!VALID_FRAME_TYPES.has(rawType)) {
          this.#state = 'failed';
          throw Object.assign(new Error(`unknown pipe frame type 0x${rawType.toString(16)}`), {
            code: 'node_pipe_protocol_error',
          });
        }
        if (length > this.#maxPayloadBytes) {
          this.#state = 'failed';
          throw Object.assign(
            new Error(`pipe frame payload exceeds ${this.#maxPayloadBytes}-byte limit (got ${length})`),
            { code: 'node_pipe_protocol_error' },
          );
        }
        if (rawType === NODE_PIPE_FRAME.STDIN_EOF && length !== 0) {
          this.#state = 'failed';
          throw Object.assign(
            new Error(`stdin_eof frame must have zero payload length (got ${length})`),
            { code: 'node_pipe_protocol_error' },
          );
        }
        if (length === 0) {
          frames.push({ type: rawType as NodePipeFrameType, payload: Buffer.alloc(0) });
          this.#headerFilled = 0;
          continue;
        }
        this.#frameType = rawType as NodePipeFrameType;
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

export interface OpenNodePipeOptions {
  pipeWsUrl: string;
  nodeId: string;
  token: string;
  pipeId: string;
  isGenerationActive: () => boolean;
  signal?: AbortSignal;
}

/**
 * Dial Hub `/ws/node-pipe`, send `NodePipeHello`, and wait for `{ type: 'ok' }` before returning
 * a `Duplex` with `highWaterMark: 256 KiB`.
 */
export function openNodePipeStream(options: OpenNodePipeOptions): Promise<Duplex> {
  const { pipeWsUrl, nodeId, token, pipeId, isGenerationActive, signal } = options;
  if (!isGenerationActive()) {
    return Promise.reject(
      Object.assign(new Error('pipe transport unavailable (connection generation retired)'), { code: 'aborted' }),
    );
  }
  if (signal?.aborted) {
    return Promise.reject(Object.assign(new Error('pipe handshake aborted'), { code: 'aborted' }));
  }

  return new Promise<Duplex>((resolve, reject) => {
    let settled = false;
    let ws: WebSocket | undefined;
    let connectTimer: NodeJS.Timeout | undefined;
    let frameTimer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    let onClose: (() => void) | undefined;

    const guardError = (err: Error): void => {
      if (settled) {
        try {
          ws?.terminate();
        } catch {
          // Already destroyed.
        }
        return;
      }
      cleanup(err);
    };

    const cleanup = (error?: Error): void => {
      if (settled) return;
      settled = true;
      if (connectTimer !== undefined) clearTimeout(connectTimer);
      if (frameTimer !== undefined) clearTimeout(frameTimer);
      if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort);
      ws?.removeAllListeners('message');
      ws?.removeAllListeners('open');
      ws?.removeListener('error', guardError);
      if (onClose !== undefined) ws?.removeListener('close', onClose);
      ws?.once('error', () => {
        try {
          ws?.terminate();
        } catch {
          // Already destroyed.
        }
      });
      if (signal?.aborted) ws?.terminate();
      else {
        try {
          ws?.close();
        } catch {
          ws?.terminate();
        }
      }
      reject(
        error ??
          Object.assign(new Error('pipe WebSocket closed before handshake completed'), { code: 'aborted' }),
      );
    };

    const detachHandshake = (): void => {
      if (frameTimer !== undefined) clearTimeout(frameTimer);
      if (connectTimer !== undefined) clearTimeout(connectTimer);
      if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort);
      ws!.removeListener('message', onMessage);
      ws!.removeListener('error', guardError);
      if (onClose !== undefined) ws!.removeListener('close', onClose);
    };

    onAbort = (): void => {
      cleanup(Object.assign(new Error('pipe handshake aborted'), { code: 'aborted' }));
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    connectTimer = setTimeout(() => {
      cleanup(
        Object.assign(new Error(`pipe WS connect timed out after ${PIPE_CONNECT_TIMEOUT_MS}ms`), {
          code: 'timeout',
        }),
      );
    }, PIPE_CONNECT_TIMEOUT_MS);
    frameTimer = setTimeout(() => {
      cleanup(
        Object.assign(new Error(`pipe control frame timed out after ${PIPE_FIRST_FRAME_TIMEOUT_MS}ms`), {
          code: 'timeout',
        }),
      );
    }, PIPE_FIRST_FRAME_TIMEOUT_MS);

    try {
      ws = new WebSocket(pipeWsUrl, { maxPayload: 1024 * 1024 });
    } catch (error) {
      cleanup(error instanceof Error ? error : new Error(String(error)));
      return;
    }

    ws.on('error', guardError);
    ws.once('open', () => {
      if (connectTimer !== undefined) {
        clearTimeout(connectTimer);
        connectTimer = undefined;
      }
      if (settled) return;
      ws!.send(JSON.stringify({ pipeId, nodeId, token }));
    });

    const onMessage = (raw: unknown): void => {
      if (settled) return;
      let frame: unknown;
      try {
        const text = decodeWsRawData(raw, PIPE_FIRST_FRAME_MAX_BYTES);
        frame = JSON.parse(text);
      } catch (err) {
        const code = (err as { code?: unknown } | null)?.code;
        if (code === 'invalid') {
          cleanup(Object.assign(new Error('pipe control frame exceeds 64KiB limit'), { code: 'invalid' }));
          return;
        }
        cleanup(Object.assign(new Error('pipe control frame is not valid JSON'), { code: 'invalid' }));
        return;
      }
      const record = frame as { type?: unknown; code?: unknown; message?: unknown } | null;
      if (frame === null || typeof frame !== 'object' || typeof record?.type !== 'string') {
        cleanup(Object.assign(new Error('pipe control frame is not a JSON object'), { code: 'invalid' }));
        return;
      }
      if (record.type === 'ok') {
        if (!isGenerationActive() || signal?.aborted) {
          cleanup(
            Object.assign(
              new Error(
                signal?.aborted
                  ? 'pipe handshake aborted'
                  : 'pipe transport unavailable (connection generation retired)',
              ),
              { code: 'aborted' },
            ),
          );
          return;
        }
        detachHandshake();
        settled = true;
        resolve(createWebSocketStream(ws!, { highWaterMark: NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES }));
        return;
      }
      detachHandshake();
      ws!.once('error', () => {
        try {
          ws!.terminate();
        } catch {
          // Already destroyed.
        }
      });
      const detail =
        typeof record.message === 'string' ? record.message : JSON.stringify(frame).slice(0, 200);
      const errCode = typeof record.code === 'string' ? record.code : 'invalid';
      settled = true;
      try {
        ws!.close();
      } catch {
        ws!.terminate();
      }
      reject(
        Object.assign(new Error(`pipe handshake rejected: ${detail}`), {
          code: errCode === 'timeout' ? 'timeout' : errCode === 'permission_denied' ? 'permission_denied' : 'invalid',
        }),
      );
    };

    onClose = (): void => cleanup();
    ws.on('message', onMessage);
    ws.once('close', onClose);
  });
}

export interface BridgeChildProcessOptions {
  onDone: (graceful: boolean) => void;
}

/**
 * Bridge a spawned `ChildProcessWithoutNullStreams` bidirectionally to a `/ws/node-pipe` `Duplex`
 * using 5-byte binary frames with pause/resume backpressure on both directions.
 */
export function bridgeChildProcessToPipeStream(
  child: ChildProcessWithoutNullStreams,
  duplex: Duplex,
  options: BridgeChildProcessOptions,
): void {
  const decoder = new NodePipeFrameDecoder(NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES);
  let finished = false;
  let childExited = false;
  let duplexBackpressured = false;
  let stdinBackpressured = false;

  const finish = (graceful: boolean): void => {
    if (finished) return;
    finished = true;
    duplex.removeListener('data', onDuplexData);
    duplex.removeListener('drain', onDuplexDrain);
    options.onDone(graceful);
  };

  const pauseOutputs = (): void => {
    if (!child.stdout.destroyed && !child.stdout.readableEnded) child.stdout.pause();
    if (!child.stderr.destroyed && !child.stderr.readableEnded) child.stderr.pause();
  };

  const resumeOutputs = (): void => {
    if (!child.stdout.destroyed && !child.stdout.readableEnded) child.stdout.resume();
    if (!child.stderr.destroyed && !child.stderr.readableEnded) child.stderr.resume();
  };

  const onDuplexDrain = (): void => {
    if (!duplexBackpressured) return;
    duplexBackpressured = false;
    if (!finished) resumeOutputs();
  };

  const writeDataFrames = (
    type: typeof NODE_PIPE_FRAME.STDOUT | typeof NODE_PIPE_FRAME.STDERR,
    chunk: Buffer | Uint8Array | string,
  ): void => {
    if (finished || duplex.destroyed || !duplex.writable) return;
    const buf =
      typeof chunk === 'string'
        ? Buffer.from(chunk, 'utf8')
        : Buffer.isBuffer(chunk)
          ? chunk
          : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const frames = encodeNodePipeFramesChunked(type, buf);
    for (const frame of frames) {
      if (duplex.destroyed || !duplex.writable) return;
      const ok = duplex.write(frame);
      if (!ok && !duplexBackpressured) {
        duplexBackpressured = true;
        pauseOutputs();
      }
    }
  };

  const sendExitAndEnd = (payload: NodePipeExitPayload): void => {
    if (finished) return;
    if (!duplex.destroyed && duplex.writable) {
      const frame = encodeNodePipeFrame(
        NODE_PIPE_FRAME.EXIT,
        Buffer.from(JSON.stringify(payload), 'utf8'),
      );
      try {
        duplex.write(frame);
        duplex.end();
      } catch {
        // Transport already closing.
      }
    }
    finish(true);
  };

  // Prevent unhandled EPIPE if child exits before queued stdin data finishes draining.
  child.stdin.on('error', () => undefined);

  const onDuplexData = (raw: Buffer | Uint8Array | string): void => {
    if (finished) return;
    const buf =
      typeof raw === 'string'
        ? Buffer.from(raw, 'utf8')
        : Buffer.isBuffer(raw)
          ? raw
          : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    let frames: DecodedNodePipeFrame[];
    try {
      frames = decoder.push(buf);
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      if (!childExited) {
        try {
          child.kill('SIGTERM');
        } catch {
          // Ignore.
        }
      }
      duplex.destroy(err);
      finish(false);
      return;
    }

    for (const frame of frames) {
      if (finished) return;
      switch (frame.type) {
        case NODE_PIPE_FRAME.STDIN: {
          if (frame.payload.length > 0 && !child.stdin.destroyed && child.stdin.writable) {
            const ok = child.stdin.write(frame.payload);
            if (!ok && !stdinBackpressured) {
              stdinBackpressured = true;
              duplex.pause();
              child.stdin.once('drain', () => {
                stdinBackpressured = false;
                if (!finished && !duplex.destroyed) duplex.resume();
              });
            }
          }
          break;
        }
        case NODE_PIPE_FRAME.STDIN_EOF: {
          if (!child.stdin.destroyed && child.stdin.writable) {
            child.stdin.end();
          }
          break;
        }
        case NODE_PIPE_FRAME.KILL: {
          let signal: NodeJS.Signals = 'SIGTERM';
          if (frame.payload.length > 0) {
            try {
              const parsed = JSON.parse(frame.payload.toString('utf8')) as { signal?: unknown };
              if (typeof parsed?.signal === 'string' && parsed.signal.length > 0) {
                signal = parsed.signal as NodeJS.Signals;
              }
            } catch {
              // Fall back to SIGTERM on malformed optional signal field.
            }
          }
          if (!childExited) {
            try {
              // Signal only the direct child PID (never the detached process group).
              child.kill(signal);
            } catch {
              // Already exited or invalid signal.
            }
          }
          break;
        }
        default: {
          if (!childExited) {
            try {
              child.kill('SIGTERM');
            } catch {
              // Ignore.
            }
          }
          duplex.destroy(
            Object.assign(
              new Error(`unexpected Hub->Node pipe frame type 0x${frame.type.toString(16)}`),
              { code: 'node_pipe_protocol_error' },
            ),
          );
          finish(false);
          return;
        }
      }
    }
  };

  duplex.on('drain', onDuplexDrain);
  duplex.on('data', onDuplexData);

  child.stdout.on('data', (chunk: Buffer) => writeDataFrames(NODE_PIPE_FRAME.STDOUT, chunk));
  child.stderr.on('data', (chunk: Buffer) => writeDataFrames(NODE_PIPE_FRAME.STDERR, chunk));

  // `close` fires strictly after child exit AND stdout/stderr have ended.
  child.once('close', (exitCode, signal) => {
    childExited = true;
    sendExitAndEnd({ exitCode: exitCode ?? null, signal: signal ?? null });
  });

  child.once('error', (err) => {
    childExited = true;
    sendExitAndEnd({ exitCode: null, signal: null, spawnError: err.message });
  });

  const onTransportLost = (): void => {
    if (finished) return;
    if (!childExited) {
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore.
      }
    }
    finish(false);
  };

  duplex.once('error', onTransportLost);
  duplex.once('close', onTransportLost);
}
