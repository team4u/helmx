/**
 * Node-side bidirectional pipe process handler (`nodePipeOpen` / `nodePipeAbort`):
 *
 * - Strictly validates input (`invalid` on bad shape / unknown fields / NUL bytes / malformed `unsetEnv`);
 * - Builds the child env from the host baseline with `unsetEnv` (exact names / `*` globs) removed BEFORE the
 *   explicit `input.env` overlay, so inherited host debug switches (e.g. `PSMUX_*_DEBUG`, `TMUX`) cannot leak in;
 * - Rejects new pipe processes with `node_draining` while draining;
 * - Connects `/ws/node-pipe` and waits for `{ type: 'ok' }` BEFORE calling `child_process.spawn`
 *   (prevents orphan processes when auth/epoch fails);
 * - On `spawn` error, emits `0x06 exit` with `spawnError` on the stream, closes it, and returns
 *   `{ ok: false, error: { code: 'spawn_error', message } }`;
 * - Distinguishes `blockingPipes` (`detachable !== true`) vs `detachablePipes` (`detachable === true`):
 *   `getBlockingPipeCount()` excludes detachable pipes so upgrades aren't blocked by reconnectable
 *   observation pipes, and `teardownDetachablePipes()` sends SIGTERM to direct detachable children
 *   with a 2s grace before destroying their `/ws/node-pipe` streams.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Duplex } from 'node:stream';
import { normalizePipeProcessInput } from '@helmx/env-io';
import {
  NODE_PIPE_FRAME,
  type NodePipeExitPayload,
  type RpcResult,
} from '@helmx/protocol';
import { drainingRejection, invalidInput, rpcFail } from './env-rpc-shared.js';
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
  /** Opens the daemon-authenticated WS pipe duplex stream for `pipeId` (resolves only after `{ type: 'ok' }`). */
  openPipeStream?: (pipeId: string, signal?: AbortSignal) => Promise<Duplex>;
  /** Daemon-injected base env vars (merged via `getShellEnv` after stripping daemon credentials). */
  shellEnv?: Record<string, string | undefined>;
  isDisposed(): boolean;
  isDraining(): boolean;
  /** Grace window (ms) after sending SIGTERM to detachable children during drain before destroying streams. */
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

function destroyChildStreams(child: ChildProcessWithoutNullStreams): void {
  for (const stream of [child.stdin, child.stdout, child.stderr]) {
    try {
      stream.destroy();
    } catch {
      // Ignore.
    }
  }
}

export function createPipeHandler(options: PipeHandlerOptions): PipeHandler {
  const { openPipeStream, shellEnv, isDisposed, isDraining } = options;
  const detachableGraceMs =
    typeof options.detachableGraceMs === 'number' &&
    Number.isFinite(options.detachableGraceMs) &&
    options.detachableGraceMs >= 0
      ? options.detachableGraceMs
      : DETACHABLE_TEARDOWN_GRACE_MS;

  const activePipes = new Map<string, ActivePipe>();
  const pipeWaiters = new Set<Promise<void>>();

  const newPipe = (pipeId: string, detachable: boolean): ActivePipe => {
    let settle!: () => void;
    const lifecycle = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const pipe: ActivePipe = {
      pipeId,
      detachable,
      controller: new AbortController(),
      lifecycle,
      settle,
    };
    pipeWaiters.add(lifecycle);
    activePipes.set(pipeId, pipe);
    return pipe;
  };

  /** Abort handshake, kill direct child (if requested), optionally destroy duplex, and release tracking idempotently. */
  const teardownPipe = (
    pipe: ActivePipe,
    opts: { killChild?: boolean; destroyDuplex?: boolean } = {},
  ): void => {
    const { killChild = true, destroyDuplex = true } = opts;
    if (activePipes.get(pipe.pipeId) !== pipe) return;
    activePipes.delete(pipe.pipeId);
    if (pipe.graceTimer !== undefined) {
      clearTimeout(pipe.graceTimer);
      pipe.graceTimer = undefined;
    }
    pipe.controller.abort(new Error('pipe aborted'));
    if (killChild && pipe.child !== undefined && pipe.child.exitCode === null && pipe.child.signalCode === null) {
      try {
        pipe.child.kill('SIGTERM');
      } catch {
        // Already exited.
      }
    }
    if (pipe.child !== undefined) destroyChildStreams(pipe.child);
    if (destroyDuplex && pipe.duplex !== undefined && !pipe.duplex.destroyed) {
      pipe.duplex.once('error', () => undefined);
      try {
        void Promise.resolve(pipe.duplex.destroy()).catch(() => undefined);
      } catch {
        // Ignore sync throw.
      }
    }
    pipeWaiters.delete(pipe.lifecycle);
    pipe.settle();
  };

  const nodePipeOpen = async (raw: unknown): Promise<RpcResult<null>> => {
    const validated = normalizePipeProcessInput(raw, {
      label: 'nodePipeOpen',
      requirePipeId: true,
      defaultTimeoutMs: PIPE_OPEN_DEFAULT_MS,
    });
    if (!validated.ok) return invalidInput(validated.message);
    const input = validated.value;
    const pipeId = input.pipeId;
    if (pipeId === undefined) return invalidInput('nodePipeOpen pipeId is required');

    if (typeof openPipeStream !== 'function') {
      return {
        ok: false,
        error: {
          code: 'not_supported',
          message: 'node daemon has no pipe transport configured (openPipeStream missing); refusing nodePipeOpen',
        },
      };
    }
    if (activePipes.has(pipeId)) {
      return invalidInput(`nodePipeOpen pipeId is already active: ${JSON.stringify(pipeId)}`);
    }
    if (isDisposed()) {
      return { ok: false, error: { code: 'aborted', message: 'server disposed' } };
    }
    if (isDraining()) {
      return { ok: false, error: drainingRejection('pipe processes') };
    }

    const pipe = newPipe(pipeId, input.detachable);
    let settled = false;
    let settleResult: (result: RpcResult<null>) => void = () => undefined;
    const rpcResult = new Promise<RpcResult<null>>((resolve) => {
      settleResult = resolve;
    });
    const settleOnce = (result: RpcResult<null>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(budgetTimer);
      settleResult(result);
    };

    const budgetTimer = setTimeout(() => {
      settleOnce({
        ok: false,
        error: {
          code: 'timeout',
          message: `pipe open timed out after ${input.timeoutMs}ms (${input.command})`,
        },
      });
      teardownPipe(pipe);
    }, input.timeoutMs);
    budgetTimer.unref?.();

    // Step 1: dial `/ws/node-pipe` and wait for Hub `{ type: 'ok' }` BEFORE spawning any child process.
    let handshakeDone = false;
    const streamPromise = Promise.resolve(openPipeStream(pipeId, pipe.controller.signal));
    void streamPromise.then(
      (late) => {
        if (handshakeDone || activePipes.get(pipeId) !== pipe) late.destroy();
      },
      () => undefined,
    );

    let duplex: Duplex;
    let onHandshakeAbort: (() => void) | undefined;
    try {
      duplex = await new Promise<Duplex>((resolve, reject) => {
        onHandshakeAbort = () => reject(Object.assign(new Error('pipe aborted'), { code: 'aborted' }));
        if (pipe.controller.signal.aborted) {
          onHandshakeAbort();
          return;
        }
        pipe.controller.signal.addEventListener('abort', onHandshakeAbort, { once: true });
        streamPromise.then(
          (stream) => resolve(stream),
          (error) => reject(error),
        );
      });
    } catch (error) {
      handshakeDone = true;
      settleOnce(rpcFail(error));
      teardownPipe(pipe);
      return await rpcResult;
    } finally {
      if (onHandshakeAbort !== undefined) {
        pipe.controller.signal.removeEventListener('abort', onHandshakeAbort);
      }
    }

    if (settled || activePipes.get(pipeId) !== pipe || isDisposed()) {
      handshakeDone = true;
      duplex.destroy();
      teardownPipe(pipe);
      settleOnce({ ok: false, error: { code: 'aborted', message: 'pipe aborted' } });
      return await rpcResult;
    }
    if (isDraining() && pipe.detachable) {
      handshakeDone = true;
      duplex.destroy();
      teardownPipe(pipe);
      settleOnce({ ok: false, error: drainingRejection('pipe processes') });
      return await rpcResult;
    }

    handshakeDone = true;
    pipe.duplex = duplex;

    // Step 2: Hub confirmed `{ type: 'ok' }` — now spawn child process.
    // `unsetEnv` prunes the inherited host baseline; explicit `input.env` is overlaid afterwards and always wins.
    const childEnv = getShellEnv(
      shellEnv,
      input.env === undefined ? undefined : { ...input.env },
      true,
      process.platform,
      { unsetEnv: input.unsetEnv },
    );
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(input.command, input.args, {
        cwd: input.cwd,
        env: childEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: input.detached,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      emitSpawnErrorAndClose(duplex, msg);
      settleOnce({ ok: false, error: { code: 'spawn_error', message: `pipe spawn failed: ${msg}` } });
      teardownPipe(pipe, { killChild: false, destroyDuplex: false });
      return await rpcResult;
    }
    pipe.child = child;

    // Wait for spawn confirmation vs immediate spawn error (ENOENT/EACCES/bad cwd).
    const spawnOutcome = await new Promise<{ ok: true } | { ok: false; message: string; aborted?: boolean }>(
      (resolve) => {
        let done = false;
        const finishSpawn = (res: { ok: true } | { ok: false; message: string; aborted?: boolean }): void => {
          if (done) return;
          done = true;
          child.removeListener('spawn', onSpawn);
          child.removeListener('error', onError);
          pipe.controller.signal.removeEventListener('abort', onAbort);
          resolve(res);
        };
        const onSpawn = (): void => finishSpawn({ ok: true });
        const onError = (err: Error): void => finishSpawn({ ok: false, message: err.message });
        const onAbort = (): void => finishSpawn({ ok: false, message: 'pipe aborted', aborted: true });
        if (pipe.controller.signal.aborted) {
          onAbort();
          return;
        }
        child.once('spawn', onSpawn);
        child.once('error', onError);
        pipe.controller.signal.addEventListener('abort', onAbort, { once: true });
      },
    );

    if (!spawnOutcome.ok) {
      if (spawnOutcome.aborted) {
        settleOnce({ ok: false, error: { code: 'aborted', message: 'pipe aborted' } });
        teardownPipe(pipe);
        return await rpcResult;
      }
      emitSpawnErrorAndClose(duplex, spawnOutcome.message);
      settleOnce({
        ok: false,
        error: {
          code: 'spawn_error',
          message: `pipe spawn failed (${input.command}): ${spawnOutcome.message}`,
        },
      });
      // Allow exit frame to flush on the WS cleanly without destroying duplex mid-write.
      teardownPipe(pipe, { killChild: false, destroyDuplex: false });
      return await rpcResult;
    }

    if (settled || activePipes.get(pipeId) !== pipe) {
      teardownPipe(pipe);
      return await rpcResult;
    }

    bridgeChildProcessToPipeStream(child, duplex, {
      onDone: (graceful) => teardownPipe(pipe, { killChild: !graceful, destroyDuplex: !graceful }),
    });

    settleOnce({ ok: true, value: null });
    return await rpcResult;
  };

  const nodePipeAbort = async (pipeId: string): Promise<void> => {
    const pipe = activePipes.get(pipeId);
    if (pipe === undefined) return;
    teardownPipe(pipe);
  };

  /**
   * Gracefully tear down all `detachable` pipes when entering drain mode:
   * - in-flight handshakes are aborted immediately;
   * - running direct child processes receive SIGTERM, and after `detachableGraceMs` (default 2s)
   *   their `/ws/node-pipe` streams are forcibly destroyed so node upgrade never stalls.
   */
  const teardownDetachablePipes = (): void => {
    for (const pipe of [...activePipes.values()]) {
      if (!pipe.detachable) continue;
      if (pipe.child === undefined) {
        teardownPipe(pipe);
        continue;
      }
      if (pipe.child.exitCode === null && pipe.child.signalCode === null) {
        try {
          pipe.child.kill('SIGTERM');
        } catch {
          // Already exited.
        }
      }
      if (pipe.graceTimer === undefined) {
        if (detachableGraceMs === 0) {
          teardownPipe(pipe);
        } else {
          pipe.graceTimer = setTimeout(() => {
            teardownPipe(pipe);
          }, detachableGraceMs);
          pipe.graceTimer.unref?.();
        }
      }
    }
  };

  const getBlockingPipeCount = (): number => {
    let count = 0;
    for (const pipe of activePipes.values()) {
      if (!pipe.detachable) count += 1;
    }
    return count;
  };

  return {
    nodePipeOpen,
    nodePipeAbort,
    teardownDetachablePipes,
    getBlockingPipeCount,
    getActivePipeCount: () => activePipes.size,
    destroyAllPipes: () => {
      for (const pipe of [...activePipes.values()]) teardownPipe(pipe);
    },
    getPipeWaiters: () => pipeWaiters,
  };
}

function emitSpawnErrorAndClose(duplex: Duplex, message: string): void {
  if (duplex.destroyed || !duplex.writable) return;
  const payload: NodePipeExitPayload = {
    exitCode: null,
    signal: null,
    spawnError: message,
  };
  try {
    const frame = encodeNodePipeFrame(
      NODE_PIPE_FRAME.EXIT,
      Buffer.from(JSON.stringify(payload), 'utf8'),
    );
    duplex.write(frame);
    duplex.end();
  } catch {
    // Ignore transport write failures while closing.
  }
}
