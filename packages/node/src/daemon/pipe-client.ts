/**
 * Reverse WebSocket pipe process client (`/ws/node-pipe`), 5-byte binary framing codec
 * (re-exported from `@helmx/env-io`), and bidirectional backpressure bridge to a `ChildProcess`.
 */
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Duplex } from 'node:stream';
import { encodePipeFrame, encodePipeFramesChunked, PipeFrameDecoder, type DecodedPipeFrame } from '@helmx/env-io';
import { NODE_PIPE_FRAME, NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES, type NodePipeExitPayload } from '@helmx/protocol';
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

export function openNodePipeStream({ pipeWsUrl, nodeId, token, pipeId, isGenerationActive, signal }: OpenNodePipeOptions): Promise<Duplex> {
  return openNodeWsStream({
    label: 'pipe',
    wsUrl: pipeWsUrl,
    helloPayload: { pipeId, nodeId, token },
    isGenerationActive,
    ...(signal !== undefined ? { signal } : {}),
    wsOptions: { maxPayload: 1024 * 1024 },
    streamHighWaterMark: NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES,
    mapRejectionCode: ({ code }) => (code === 'timeout' ? 'timeout' : code === 'permission_denied' ? 'permission_denied' : 'invalid'),
  });
}

const toBuffer = (chunk: Buffer | Uint8Array | string): Buffer =>
  typeof chunk === 'string'
    ? Buffer.from(chunk, 'utf8')
    : Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);

export interface BridgeChildProcessOptions {
  onDone: (graceful: boolean) => void;
}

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

  const killChildQuietly = (sig: NodeJS.Signals = 'SIGTERM'): void => {
    if (childExited) return;
    try { child.kill(sig); } catch { /* already exited or invalid signal */ }
  };

  const setOutputPaused = (paused: boolean): void => {
    for (const s of [child.stdout, child.stderr]) {
      if (!s.destroyed && !s.readableEnded) paused ? s.pause() : s.resume();
    }
  };

  const finish = (graceful: boolean): void => {
    if (finished) return;
    finished = true;
    duplex.removeListener('data', onDuplexData);
    duplex.removeListener('drain', onDuplexDrain);
    for (const ev of ['error', 'end', 'close'] as const) duplex.removeListener(ev, onTransportLost);
    options.onDone(graceful);
  };

  const onDuplexDrain = (): void => {
    if (!duplexBackpressured) return;
    duplexBackpressured = false;
    if (!finished) setOutputPaused(false);
  };

  const writeDataFrames = (type: typeof NODE_PIPE_FRAME.STDOUT | typeof NODE_PIPE_FRAME.STDERR, chunk: Buffer | Uint8Array | string): void => {
    if (finished || duplex.destroyed || !duplex.writable) return;
    for (const frame of encodePipeFramesChunked(type, toBuffer(chunk))) {
      if (duplex.destroyed || !duplex.writable) return;
      if (!duplex.write(frame) && !duplexBackpressured) {
        duplexBackpressured = true;
        setOutputPaused(true);
      }
    }
  };

  const sendExitAndEnd = (payload: NodePipeExitPayload): void => {
    if (finished) return;
    if (!duplex.destroyed && duplex.writable) {
      try {
        duplex.write(encodePipeFrame(NODE_PIPE_FRAME.EXIT, Buffer.from(JSON.stringify(payload), 'utf8')));
        duplex.end();
      } catch { /* transport closing */ }
    }
    finish(true);
  };

  const abortWithError = (err: Error): void => {
    killChildQuietly('SIGTERM');
    duplex.destroy(err);
    finish(false);
  };

  child.stdin.on('error', () => undefined);

  const onDuplexData = (raw: Buffer | Uint8Array | string): void => {
    if (finished) return;
    let frames: DecodedPipeFrame[];
    try {
      frames = decoder.push(toBuffer(raw));
    } catch (error) {
      abortWithError(error instanceof Error ? error : new Error(String(error)));
      return;
    }

    for (const frame of frames) {
      if (finished) return;
      if (frame.type === NODE_PIPE_FRAME.STDIN) {
        if (frame.payload.length > 0 && !child.stdin.destroyed && child.stdin.writable) {
          if (!child.stdin.write(frame.payload) && !stdinBackpressured) {
            stdinBackpressured = true;
            duplex.pause();
            child.stdin.once('drain', () => {
              stdinBackpressured = false;
              if (!finished && !duplex.destroyed) duplex.resume();
            });
          }
        }
      } else if (frame.type === NODE_PIPE_FRAME.STDIN_EOF) {
        if (!child.stdin.destroyed && child.stdin.writable) child.stdin.end();
      } else if (frame.type === NODE_PIPE_FRAME.KILL) {
        let signal: NodeJS.Signals = 'SIGTERM';
        if (frame.payload.length > 0) {
          try {
            const parsed = JSON.parse(frame.payload.toString('utf8')) as { signal?: unknown };
            if (typeof parsed?.signal === 'string' && parsed.signal.length > 0) signal = parsed.signal as NodeJS.Signals;
          } catch { /* fall back to SIGTERM */ }
        }
        killChildQuietly(signal);
      } else {
        abortWithError(Object.assign(new Error(`unexpected Hub->Node pipe frame type 0x${frame.type.toString(16)}`), { code: 'node_pipe_protocol_error' }));
        return;
      }
    }
  };

  const onTransportLost = (): void => {
    if (finished) return;
    killChildQuietly('SIGTERM');
    finish(false);
  };

  duplex.on('drain', onDuplexDrain);
  duplex.on('data', onDuplexData);
  child.stdout.on('data', (chunk: Buffer) => writeDataFrames(NODE_PIPE_FRAME.STDOUT, chunk));
  child.stderr.on('data', (chunk: Buffer) => writeDataFrames(NODE_PIPE_FRAME.STDERR, chunk));
  child.once('close', (exitCode, signal) => { childExited = true; sendExitAndEnd({ exitCode: exitCode ?? null, signal: signal ?? null }); });
  child.once('error', (err) => { childExited = true; sendExitAndEnd({ exitCode: null, signal: null, spawnError: err.message }); });
  // `createWebSocketStream` sets `autoDestroy: false, emitClose: false`, so also listen to `'end'`.
  duplex.once('error', onTransportLost);
  duplex.once('end', onTransportLost);
  duplex.once('close', onTransportLost);
}
