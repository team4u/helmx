/**
 * Reverse WebSocket pipe process client (`/ws/node-pipe`), 5-byte binary framing codec
 * (re-exported from `@helmx/env-io`), and bidirectional backpressure bridge to a spawned `ChildProcess`.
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
import {
  encodePipeFrame,
  encodePipeFramesChunked,
  PipeFrameDecoder,
  type DecodedPipeFrame,
} from '@helmx/env-io';
import {
  NODE_PIPE_FRAME,
  NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES,
  type NodePipeExitPayload,
} from '@helmx/protocol';
import { openNodeWsStream } from './ws-stream-client.js';

export {
  encodePipeFrame as encodeNodePipeFrame,
  encodePipeFramesChunked as encodeNodePipeFramesChunked,
  PipeFrameDecoder as NodePipeFrameDecoder,
  type DecodedPipeFrame as DecodedNodePipeFrame,
};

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
  return openNodeWsStream({
    label: 'pipe',
    wsUrl: pipeWsUrl,
    helloPayload: { pipeId, nodeId, token },
    isGenerationActive,
    ...(signal !== undefined ? { signal } : {}),
    wsOptions: { maxPayload: 1024 * 1024 },
    streamHighWaterMark: NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES,
    mapRejectionCode: ({ code }) =>
      code === 'timeout' ? 'timeout' : code === 'permission_denied' ? 'permission_denied' : 'invalid',
  });
}

function toBuffer(chunk: Buffer | Uint8Array | string): Buffer {
  if (typeof chunk === 'string') return Buffer.from(chunk, 'utf8');
  return Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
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
  const decoder = new PipeFrameDecoder(NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES);
  let finished = false;
  let childExited = false;
  let duplexBackpressured = false;
  let stdinBackpressured = false;

  const finish = (graceful: boolean): void => {
    if (finished) return;
    finished = true;
    duplex.removeListener('data', onDuplexData);
    duplex.removeListener('drain', onDuplexDrain);
    duplex.removeListener('error', onTransportLost);
    duplex.removeListener('end', onTransportLost);
    duplex.removeListener('close', onTransportLost);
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
    const frames = encodePipeFramesChunked(type, toBuffer(chunk));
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
      const frame = encodePipeFrame(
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
    let frames: DecodedPipeFrame[];
    try {
      frames = decoder.push(toBuffer(raw));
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

  // `createWebSocketStream` sets `autoDestroy: false, emitClose: false`, so a clean WS Close from the
  // peer or reverse proxy pushes EOF (`'end'`) without emitting `'close'` while writable is still open;
  // listen to `'end'` as well so child processes are terminated and never leak as orphans.
  duplex.once('error', onTransportLost);
  duplex.once('end', onTransportLost);
  duplex.once('close', onTransportLost);
}
