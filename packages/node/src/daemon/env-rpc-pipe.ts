/**
 * Node-side bidirectional pipe process handler (`nodePipeOpen` / `nodePipeAbort`):
 * validates input, dials `/ws/node-pipe` before spawning (no orphans on auth/epoch failure),
 * bridges 5-byte frames with backpressure, and separates blocking vs detachable pipes on drain.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Duplex } from 'node:stream';
import { normalizePipeProcessInput } from '@helmx/env-io';
import { NODE_PIPE_FRAME, type NodePipeExitPayload, type RpcResult } from '@helmx/protocol';
import {
  createBudgetedRpcOp,
  drainingRejection,
  invalidInput,
  raceStreamHandshake,
  rpcFail,
  safeDestroyDuplex,
} from './env-rpc-shared.js';
import { getShellEnv } from './local-env.js';
import { bridgeChildProcessToPipeStream, encodeNodePipeFrame } from './pipe-client.js';

const PIPE_OPEN_DEFAULT_MS = 15_000;
const DETACHABLE_TEARDOWN_GRACE_MS = 2_000;

interface ActivePipe {
  pipeId: string;
  detachable: boolean;
  controller: AbortController;
  duplex?: Duplex;
  child?: ChildProcessWithoutNullStreams;
  graceTimer?: NodeJS.Timeout;
  lifecycle: Promise<void>;
  settle(): void;
}

export interface PipeHandlerOptions {
  openPipeStream?: (pipeId: string, signal?: AbortSignal) => Promise<Duplex>;
  shellEnv?: Record<string, string | undefined>;
  isDisposed(): boolean;
  isDraining(): boolean;
  detachableGraceMs?: number;
}

export interface PipeHandler {
  nodePipeOpen(raw: unknown): Promise<RpcResult<null>>;
  nodePipeAbort(pipeId: string): Promise<void>;
  teardownDetachablePipes(): void;
  getBlockingPipeCount(): number;
  getActivePipeCount(): number;
  destroyAllPipes(): void;
  getPipeWaiters(): Set<Promise<void>>;
}

function emitSpawnErrorAndClose(duplex: Duplex, message: string): void {
  if (duplex.destroyed || !duplex.writable) return;
  const payload: NodePipeExitPayload = { exitCode: null, signal: null, spawnError: message };
  try {
    duplex.write(encodeNodePipeFrame(NODE_PIPE_FRAME.EXIT, Buffer.from(JSON.stringify(payload), 'utf8')));
    duplex.end();
  } catch { /* closing */ }
}

const killDirectChild = (child: ChildProcessWithoutNullStreams | undefined): void => {
  if (child === undefined || child.exitCode !== null || child.signalCode !== null) return;
  try { child.kill('SIGTERM'); } catch { /* already exited */ }
};

export function createPipeHandler(options: PipeHandlerOptions): PipeHandler {
  const { openPipeStream, shellEnv, isDisposed, isDraining } = options;
  const detachableGraceMs =
    typeof options.detachableGraceMs === 'number' && Number.isFinite(options.detachableGraceMs) && options.detachableGraceMs >= 0
      ? options.detachableGraceMs
      : DETACHABLE_TEARDOWN_GRACE_MS;

  const activePipes = new Map<string, ActivePipe>();
  const pipeWaiters = new Set<Promise<void>>();

  const teardownPipe = (pipe: ActivePipe, { killChild = true, destroyDuplex = true } = {}): void => {
    if (activePipes.get(pipe.pipeId) !== pipe) return;
    activePipes.delete(pipe.pipeId);
    if (pipe.graceTimer !== undefined) { clearTimeout(pipe.graceTimer); pipe.graceTimer = undefined; }
    pipe.controller.abort(new Error('pipe aborted'));
    if (killChild) killDirectChild(pipe.child);
    if (pipe.child !== undefined) {
      for (const s of [pipe.child.stdin, pipe.child.stdout, pipe.child.stderr]) { try { s.destroy(); } catch { /* ignore */ } }
    }
    if (destroyDuplex) safeDestroyDuplex(pipe.duplex);
    pipeWaiters.delete(pipe.lifecycle);
    pipe.settle();
  };

  const nodePipeOpen = async (raw: unknown): Promise<RpcResult<null>> => {
    const validated = normalizePipeProcessInput(raw, { label: 'nodePipeOpen', requirePipeId: true, defaultTimeoutMs: PIPE_OPEN_DEFAULT_MS });
    if (!validated.ok) return invalidInput(validated.message);
    const input = validated.value;
    const pipeId = input.pipeId;
    if (pipeId === undefined) return invalidInput('nodePipeOpen pipeId is required');
    if (typeof openPipeStream !== 'function') {
      return { ok: false, error: { code: 'not_supported', message: 'node daemon has no pipe transport configured (openPipeStream missing); refusing nodePipeOpen' } };
    }
    if (activePipes.has(pipeId)) return invalidInput(`nodePipeOpen pipeId is already active: ${JSON.stringify(pipeId)}`);
    if (isDisposed()) return { ok: false, error: { code: 'aborted', message: 'server disposed' } };
    if (isDraining()) return { ok: false, error: drainingRejection('pipe processes') };

    let settle!: () => void;
    const lifecycle = new Promise<void>((r) => { settle = r; });
    const pipe: ActivePipe = { pipeId, detachable: input.detachable, controller: new AbortController(), lifecycle, settle };
    pipeWaiters.add(lifecycle);
    activePipes.set(pipeId, pipe);

    const op = createBudgetedRpcOp(input.timeoutMs, () => {
      op.settleOnce({ ok: false, error: { code: 'timeout', message: `pipe open timed out after ${input.timeoutMs}ms (${input.command})` } });
      teardownPipe(pipe);
    }, true);

    let duplex: Duplex;
    try {
      duplex = await raceStreamHandshake(
        () => openPipeStream(pipeId, pipe.controller.signal),
        pipe.controller.signal,
        'pipe aborted',
        () => activePipes.get(pipeId) !== pipe,
      );
    } catch (error) {
      op.settleOnce(rpcFail(error));
      teardownPipe(pipe);
      return op.promise;
    }

    if (op.isSettled() || activePipes.get(pipeId) !== pipe || isDisposed()) {
      duplex.destroy();
      teardownPipe(pipe);
      op.settleOnce({ ok: false, error: { code: 'aborted', message: 'pipe aborted' } });
      return op.promise;
    }
    if (isDraining() && pipe.detachable) {
      duplex.destroy();
      teardownPipe(pipe);
      op.settleOnce({ ok: false, error: drainingRejection('pipe processes') });
      return op.promise;
    }
    pipe.duplex = duplex;

    const childEnv = getShellEnv(shellEnv, input.env === undefined ? undefined : { ...input.env }, true, process.platform, { unsetEnv: input.unsetEnv });
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(input.command, input.args, { cwd: input.cwd, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'], detached: input.detached });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      emitSpawnErrorAndClose(duplex, msg);
      op.settleOnce({ ok: false, error: { code: 'spawn_error', message: `pipe spawn failed: ${msg}` } });
      teardownPipe(pipe, { killChild: false, destroyDuplex: false });
      return op.promise;
    }
    pipe.child = child;

    const spawnOutcome = await new Promise<{ ok: true } | { ok: false; message: string; aborted?: boolean }>((resolve) => {
      let done = false;
      const finish = (res: { ok: true } | { ok: false; message: string; aborted?: boolean }): void => {
        if (done) return;
        done = true;
        child.removeListener('spawn', onSpawn);
        child.removeListener('error', onError);
        pipe.controller.signal.removeEventListener('abort', onAbort);
        resolve(res);
      };
      const onSpawn = (): void => finish({ ok: true });
      const onError = (err: Error): void => finish({ ok: false, message: err.message });
      const onAbort = (): void => finish({ ok: false, message: 'pipe aborted', aborted: true });
      if (pipe.controller.signal.aborted) { onAbort(); return; }
      child.once('spawn', onSpawn);
      child.once('error', onError);
      pipe.controller.signal.addEventListener('abort', onAbort, { once: true });
    });

    if (!spawnOutcome.ok) {
      if (spawnOutcome.aborted) {
        op.settleOnce({ ok: false, error: { code: 'aborted', message: 'pipe aborted' } });
        teardownPipe(pipe);
      } else {
        emitSpawnErrorAndClose(duplex, spawnOutcome.message);
        op.settleOnce({ ok: false, error: { code: 'spawn_error', message: `pipe spawn failed (${input.command}): ${spawnOutcome.message}` } });
        teardownPipe(pipe, { killChild: false, destroyDuplex: false });
      }
      return op.promise;
    }
    if (op.isSettled() || activePipes.get(pipeId) !== pipe) { teardownPipe(pipe); return op.promise; }

    bridgeChildProcessToPipeStream(child, duplex, { onDone: (graceful) => teardownPipe(pipe, { killChild: !graceful, destroyDuplex: !graceful }) });
    op.settleOnce({ ok: true, value: null });
    return op.promise;
  };

  return {
    nodePipeOpen,
    nodePipeAbort: async (pipeId) => { const p = activePipes.get(pipeId); if (p) teardownPipe(p); },
    teardownDetachablePipes: () => {
      for (const pipe of [...activePipes.values()]) {
        if (!pipe.detachable) continue;
        if (pipe.child === undefined) { teardownPipe(pipe); continue; }
        killDirectChild(pipe.child);
        if (pipe.graceTimer === undefined) {
          if (detachableGraceMs === 0) teardownPipe(pipe);
          else { pipe.graceTimer = setTimeout(() => teardownPipe(pipe), detachableGraceMs); pipe.graceTimer.unref?.(); }
        }
      }
    },
    getBlockingPipeCount: () => { let n = 0; for (const p of activePipes.values()) if (!p.detachable) n += 1; return n; },
    getActivePipeCount: () => activePipes.size,
    destroyAllPipes: () => { for (const p of [...activePipes.values()]) teardownPipe(p); },
    getPipeWaiters: () => pipeWaiters,
  };
}
