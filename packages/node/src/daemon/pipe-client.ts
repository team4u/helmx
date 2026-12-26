import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Duplex } from 'node:stream';
import { encodePipeFrame, encodePipeFramesChunked } from '@helmx/env-io';
import { pipeWriter, pipeFrameListener, signalPipeChild } from '@helmx/env-io/internal/pipe';
import { NODE_PIPE_FRAME, type NodePipeExitPayload } from '@helmx/protocol';

export function sendPipeExit(duplex: Duplex, payload: NodePipeExitPayload): void {
  if (duplex.destroyed || !duplex.writable) return;
  try {
    duplex.write(encodePipeFrame(NODE_PIPE_FRAME.EXIT, Buffer.from(JSON.stringify(payload), 'utf8')));
    duplex.end();
  } catch { /* transport closing */ }
}

function parseSignal(payload: Buffer): NodeJS.Signals {
  try {
    const parsed = JSON.parse(payload.toString('utf8')) as { signal?: unknown };
    if (typeof parsed?.signal === 'string' && parsed.signal.length > 0) return parsed.signal as NodeJS.Signals;
  } catch { /* fall back to SIGTERM */ }
  return 'SIGTERM';
}

export function bridgeChildProcessToPipeStream(
  child: ChildProcessWithoutNullStreams,
  duplex: Duplex,
  options: { onDone(graceful: boolean): void },
): void {
  let finished = false;
  const stopped = () => finished;
  const writeInput = pipeWriter([duplex], stopped);
  const writeOutput = pipeWriter([child.stdout, child.stderr], stopped);
  const onTransportLost = () => finish();
  const read = pipeFrameListener(stopped, ({ type, payload }) => {
    switch (type) {
      case NODE_PIPE_FRAME.STDIN: return writeInput(child.stdin, payload);
      case NODE_PIPE_FRAME.STDIN_EOF:
        if (child.stdin.writable) child.stdin.end();
        return;
      case NODE_PIPE_FRAME.KILL: return signalPipeChild(child, parseSignal(payload));
      default: fail(Object.assign(new Error(`unexpected Hub->Node pipe frame type 0x${type.toString(16)}`), { code: 'node_pipe_protocol_error' }));
    }
  }, fail);

  function fail(error: unknown) {
    duplex.destroy(error instanceof Error ? error : new Error(String(error)));
    finish();
  }

  // The stream owner unregisters before terminating a direct child on transport loss.
  function finish(exit?: NodePipeExitPayload) {
    if (finished) return;
    finished = true;
    if (exit) sendPipeExit(duplex, exit);
    duplex.off('data', read);
    // destroy(error) can emit after finish returns. Keep a listener without retaining the child.
    duplex.once('error', () => undefined);
    for (const event of ['error', 'end', 'close'] as const) duplex.off(event, onTransportLost);
    options.onDone(exit !== undefined);
  }

  for (const [stream, type] of [[child.stdout, NODE_PIPE_FRAME.STDOUT], [child.stderr, NODE_PIPE_FRAME.STDERR]] as const) {
    stream.on('data', (chunk: Buffer) => {
      if (!finished && duplex.writable) {
        for (const frame of encodePipeFramesChunked(type, chunk)) writeOutput(duplex, frame);
      }
    });
  }
  child.once('close', (exitCode, signal) => finish({ exitCode, signal }));
  child.once('error', err => finish({ exitCode: null, signal: null, spawnError: err.message }));
  // `createWebSocketStream` sets `autoDestroy: false, emitClose: false`, so also listen to `'end'`.
  for (const event of ['error', 'end', 'close'] as const) duplex.once(event, onTransportLost);
  duplex.on('data', read);
}
