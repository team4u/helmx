/** Reverse streams live from admission through handshake and forwarding, including during drain. */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import { buildChildShellEnv, normalizePipeProcessInput, type NormalizedPipeProcessInput } from '@helmx/env-io';
import { isJsonObject, type NodeEnvRpcFunctions, type RpcEnvError, type RpcResult } from '@helmx/protocol';
import type { NodeEnvRpcServerOptions } from './env-rpc-server.js';
import { drainingRejection, invalidInput, safeDestroyDuplex, toRpcError } from './env-rpc-shared.js';
import { bridgeChildProcessToPipeStream, sendPipeExit } from './pipe-client.js';

type StreamTarget = NormalizedPipeProcessInput | { host: string; port: number; timeoutMs: number };
type StreamMethods = Required<Pick<NodeEnvRpcFunctions, 'nodeTunnelOpen' | 'nodeTunnelAbort' | 'nodePipeOpen' | 'nodePipeAbort'>>;
interface ActiveStream {
  detachable: boolean;
  close(): void;
  drain(): void;
}

function killDirectChild(child: ChildProcessWithoutNullStreams): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try { child.kill('SIGTERM'); } catch { /* already exited */ }
}

/** The opener may ignore cancellation. Reclaim a late stream even after its id has been reused. */
async function handshake(opening: Promise<Duplex>, signal: AbortSignal): Promise<Duplex> {
  let abort!: () => void;
  try {
    return await new Promise<Duplex>((resolve, reject) => {
      abort = () => reject(signal.reason);
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
      void opening.then((stream) => {
        if (signal.aborted) safeDestroyDuplex(stream);
        else resolve(stream);
      }, reject);
    });
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

async function connectTunnel(tcp: net.Socket, target: string, signal: AbortSignal, close: (error: RpcEnvError) => void) {
  const fail = (detail: string) => close({ code: 'connect_failed', message: `tunnel TCP connect to ${target} failed: ${detail}` });
  tcp.on('error', (err) => fail(err.message));
  try {
    await once(tcp, 'connect', { signal });
  } catch (error) {
    if (!signal.aborted) fail('connection failed');
    throw error;
  }
  signal.throwIfAborted();
  // Buffer early banners while letting libuv detect EOF/RST during authentication.
  tcp.pause();
  const pollEof = () => {};
  const peerClosed = () => fail('peer closed connection during tunnel handshake');
  tcp.on('readable', pollEof).once('end', peerClosed).once('close', peerClosed);
  if (tcp.destroyed || tcp.readableEnded) peerClosed();
  return () => tcp.off('readable', pollEof).off('end', peerClosed).off('close', peerClosed);
}

export function createStreamHandlers(options: NodeEnvRpcServerOptions, lifecycle: { isDisposed(): boolean; isDraining(): boolean }) {
  const { openPipeStream, openTunnelStream, shellEnv } = options;
  const tunnels = new Map<string, ActiveStream>();
  const pipes = new Map<string, ActiveStream>();
  const grace = options.detachablePipeGraceMs;
  const graceMs = typeof grace === 'number' && Number.isFinite(grace) && grace >= 0 ? grace : 2_000;

  async function open(id: string, input: StreamTarget): Promise<RpcResult<null>> {
    const pipe = 'command' in input;
    const kind = pipe ? 'pipe' : 'tunnel';
    const method = pipe ? 'nodePipeOpen' : 'nodeTunnelOpen';
    const dial = pipe ? openPipeStream : openTunnelStream;
    const active = pipe ? pipes : tunnels;
    if (typeof dial !== 'function') {
      const missing = pipe ? 'openPipeStream' : 'openTunnelStream';
      return { ok: false, error: { code: 'not_supported', message: `node daemon has no ${kind} transport configured (${missing} missing); refusing ${method}` } };
    }
    if (active.has(id)) return invalidInput(`${method} ${kind}Id is already active: ${JSON.stringify(id)}`);
    if (lifecycle.isDisposed()) return { ok: false, error: { code: 'aborted', message: 'server disposed' } };
    if (lifecycle.isDraining()) return { ok: false, error: drainingRejection(pipe ? 'pipe processes' : 'tunnels') };

    const target = pipe ? input.command : `${input.host}:${input.port}`;
    const tcp = pipe ? undefined : net.connect({ host: input.host, port: input.port });
    const controller = new AbortController();
    const { signal } = controller;
    let child: ChildProcessWithoutNullStreams | undefined;
    let duplex: Duplex | undefined;
    let graceTimer: NodeJS.Timeout | undefined;
    let failure: RpcEnvError | undefined;

    // Unregister before aborting. Late callbacks from this generation cannot tear down a new stream.
    function close(error?: RpcEnvError, graceful = false): void {
      if (signal.aborted) return;
      active.delete(id);
      clearTimeout(graceTimer);
      failure = error ?? { code: 'aborted', message: `${kind} aborted` };
      controller.abort(new Error(`${kind} aborted`));
      try { tcp?.destroy(); } catch { /* already destroyed */ }
      if (child) {
        if (!graceful) killDirectChild(child);
        for (const stream of [child.stdin, child.stdout, child.stderr]) {
          try { stream.destroy(); } catch { /* already closed */ }
        }
      }
      if (!graceful) safeDestroyDuplex(duplex);
    }
    const stop = () => close();
    const detachable = pipe && input.detachable;
    active.set(id, {
      detachable, close: stop,
      drain() {
        if (!detachable) return;
        if (!child) return stop();
        killDirectChild(child);
        if (graceMs === 0) stop();
        else graceTimer ??= setTimeout(stop, graceMs).unref();
      },
    });
    const timer = setTimeout(() => close({
      code: 'timeout', message: `${kind} open timed out after ${input.timeoutMs}ms (${target})`,
    }), input.timeoutMs);
    if (pipe) timer.unref();

    try {
      const unwatch = tcp && await connectTunnel(tcp, target, signal, close);
      try {
        signal.throwIfAborted();
        duplex = await handshake(dial(id, signal), signal);
      } finally {
        unwatch?.();
      }
      if (signal.aborted) {
        safeDestroyDuplex(duplex);
      } else if (lifecycle.isDisposed()) {
        stop();
      } else if (detachable && lifecycle.isDraining()) {
        close(drainingRejection('pipe processes'));
      } else if (pipe) {
        // Only spawn after the Hub accepts the reverse stream and the generation is still current.
        const env = buildChildShellEnv(shellEnv, input.env, true, process.platform, { unsetEnv: input.unsetEnv });
        try {
          child = spawn(input.command, input.args, { cwd: input.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: input.detached });
          await once(child, 'spawn', { signal });
        } catch (error) {
          if (!signal.aborted) {
            const message = error instanceof Error ? error.message : String(error);
            sendPipeExit(duplex, { exitCode: null, signal: null, spawnError: message });
            close({ code: 'spawn_error', message: `pipe spawn failed${child ? ` (${input.command})` : ''}: ${message}` }, true);
          }
          throw error;
        }
        signal.throwIfAborted();
        bridgeChildProcessToPipeStream(child, duplex, { onDone: (graceful) => close(undefined, graceful) });
      } else if (tcp) {
        tcp.once('close', stop);
        duplex.once('error', stop).once('close', stop).once('aborted', stop);
        tcp.pipe(duplex);
        duplex.pipe(tcp);
      }
    } catch (error) {
      close(toRpcError(error));
    } finally {
      clearTimeout(timer);
    }
    return failure ? { ok: false, error: failure } : { ok: true, value: null };
  }

  const methods: StreamMethods = {
    async nodePipeOpen(raw) {
      const result = normalizePipeProcessInput(raw, { label: 'nodePipeOpen', requirePipeId: true });
      if (!result.ok) return invalidInput(result.message);
      const { pipeId } = result.value;
      if (pipeId === undefined) return invalidInput('nodePipeOpen pipeId is required');
      return open(pipeId, result.value);
    },
    async nodeTunnelOpen(raw: unknown) {
      if (!isJsonObject(raw)) return invalidInput('nodeTunnelOpen input must be a plain object');
      const unknownFields = Object.keys(raw).filter((k) => !['tunnelId', 'port', 'timeoutMs', 'host'].includes(k));
      if (unknownFields.length) return invalidInput(`nodeTunnelOpen rejects unknown field(s): ${unknownFields.join(', ')}`);
      const { tunnelId, port, host = '127.0.0.1', timeoutMs = 15_000 } = raw;
      if (typeof tunnelId !== 'string' || !tunnelId || tunnelId.length > 128) return invalidInput('nodeTunnelOpen tunnelId must be a string of 1..128 characters');
      if (typeof port !== 'number' || !Number.isSafeInteger(port) || port < 1 || port > 65535) return invalidInput('nodeTunnelOpen port must be a safe integer within 1..65535');
      if (typeof host !== 'string' || !host || host.length > 255) return invalidInput('nodeTunnelOpen host must be a non-empty string of 1..255 characters');
      if (/[\s\x00-\x1f\x7f]/.test(host)) return invalidInput('nodeTunnelOpen host must not contain control or whitespace characters');
      if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return invalidInput('nodeTunnelOpen timeoutMs must be a positive finite number when present');
      return open(tunnelId, { host, port, timeoutMs: Math.floor(timeoutMs) });
    },
    async nodePipeAbort(id) { pipes.get(id)?.close(); },
    async nodeTunnelAbort(id) { tunnels.get(id)?.close(); },
  };

  return {
    methods,
    closeAll() { for (const stream of [...tunnels.values(), ...pipes.values()]) stream.close(); },
    drain() { for (const stream of [...pipes.values()]) stream.drain(); },
    getActiveTunnelCount: () => tunnels.size,
    getActivePipeCount: () => pipes.size,
    getBlockingPipeCount: () => [...pipes.values()].filter((p) => !p.detachable).length,
  };
}
