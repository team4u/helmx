/**
 * Node-side bidirectional pipe process handler (`nodePipeOpen` / `nodePipeAbort`):
 *
 * - Strictly validates input (`invalid` on bad shape / unknown fields / NUL bytes);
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
import {
  NODE_PIPE_FRAME,
  type NodePipeExitPayload,
  type RpcResult,
} from '@helmx/protocol';
import { drainingRejection, invalidInput, isRecord, rpcFail } from './env-rpc-shared.js';
import { getShellEnv } from './local-env.js';
import { bridgeChildProcessToPipeStream, encodeNodePipeFrame } from './pipe-client.js';

const PIPE_OPEN_DEFAULT_MS = 15_000;
const DETACHABLE_TEARDOWN_GRACE_MS = 2_000;
const MAX_STRING_ARG_CHARS = 4096;
const ALLOWED_PIPE_OPEN_KEYS = new Set([
  'pipeId',
  'command',
  'args',
  'cwd',
  'env',
  'detached',
  'detachable',
  'timeoutMs',
]);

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

interface ValidatedPipeOpen {
  pipeId: string;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string> | undefined;
  detached: boolean;
  detachable: boolean;
  timeoutMs: number;
}

function validatePipeOpenInput(raw: unknown): { ok: true; value: ValidatedPipeOpen } | { ok: false; error: RpcResult<null> } {
  if (!isRecord(raw) || Array.isArray(raw)) {
    return { ok: false, error: invalidInput('nodePipeOpen input must be a plain object') };
  }
  const unknownFields = Object.keys(raw).filter((k) => !ALLOWED_PIPE_OPEN_KEYS.has(k));
  if (unknownFields.length > 0) {
    return {
      ok: false,
      error: invalidInput(`nodePipeOpen rejects unknown field(s): ${unknownFields.join(', ')}`),
    };
  }
  const pipeId = raw['pipeId'];
  if (typeof pipeId !== 'string' || pipeId.length === 0 || pipeId.length > 128) {
    return { ok: false, error: invalidInput('nodePipeOpen pipeId must be a string of 1..128 characters') };
  }
  const command = raw['command'];
  if (
    typeof command !== 'string' ||
    command.length === 0 ||
    command.length > MAX_STRING_ARG_CHARS ||
    command.includes('\u0000')
  ) {
    return {
      ok: false,
      error: invalidInput('nodePipeOpen command must be a non-empty string without NUL bytes'),
    };
  }
  const rawArgs = raw['args'];
  let args: string[] = [];
  if (rawArgs !== undefined) {
    if (!Array.isArray(rawArgs)) {
      return { ok: false, error: invalidInput('nodePipeOpen args must be an array of strings') };
    }
    args = [];
    for (let i = 0; i < rawArgs.length; i++) {
      const item = rawArgs[i];
      if (typeof item !== 'string' || item.includes('\u0000')) {
        return { ok: false, error: invalidInput(`nodePipeOpen args[${i}] must be a string without NUL bytes`) };
      }
      args.push(item);
    }
  }
  const cwd = raw['cwd'];
  if (
    typeof cwd !== 'string' ||
    cwd.length === 0 ||
    cwd.length > MAX_STRING_ARG_CHARS ||
    cwd.includes('\u0000')
  ) {
    return {
      ok: false,
      error: invalidInput('nodePipeOpen cwd must be a non-empty string without NUL bytes'),
    };
  }
  const rawEnv = raw['env'];
  let env: Record<string, string> | undefined;
  if (rawEnv !== undefined) {
    if (!isRecord(rawEnv) || Array.isArray(rawEnv)) {
      return { ok: false, error: invalidInput('nodePipeOpen env must be a string map') };
    }
    env = {};
    for (const [k, v] of Object.entries(rawEnv)) {
      if (k.length === 0 || k.includes('=') || k.includes('\u0000')) {
        return { ok: false, error: invalidInput(`nodePipeOpen env has invalid key ${JSON.stringify(k)}`) };
      }
      if (typeof v !== 'string' || v.includes('\u0000')) {
        return {
          ok: false,
          error: invalidInput(`nodePipeOpen env[${JSON.stringify(k)}] must be a string without NUL bytes`),
        };
      }
      env[k] = v;
    }
  }
  const detached = raw['detached'];
  if (detached !== undefined && typeof detached !== 'boolean') {
    return { ok: false, error: invalidInput('nodePipeOpen detached must be a boolean') };
  }
  const detachable = raw['detachable'];
  if (detachable !== undefined && typeof detachable !== 'boolean') {
    return { ok: false, error: invalidInput('nodePipeOpen detachable must be a boolean') };
  }
  const rawTimeout = raw['timeoutMs'];
  if (
    rawTimeout !== undefined &&
    (typeof rawTimeout !== 'number' || !Number.isFinite(rawTimeout) || rawTimeout <= 0)
  ) {
    return { ok: false, error: invalidInput('nodePipeOpen timeoutMs must be a positive finite number') };
  }
  return {
    ok: true,
    value: {
      pipeId,
      command,
      args,
      cwd,
      env,
      detached: detached === true,
      detachable: detachable === true,
      timeoutMs: rawTimeout !== undefined ? Math.floor(rawTimeout) : PIPE_OPEN_DEFAULT_MS,
    },
  };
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
    if (pipe.child !== undefined) {
      try {
        pipe.child.stdin.destroy();
      } catch {
        // Ignore.
      }
      try {
        pipe.child.stdout.destroy();
      } catch {
        // Ignore.
      }
      try {
        pipe.child.stderr.destroy();
      } catch {
        // Ignore.
      }
    }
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
    const validated = validatePipeOpenInput(raw);
    if (!validated.ok) return validated.error;
    const input = validated.value;

    if (typeof openPipeStream !== 'function') {
      return {
        ok: false,
        error: {
          code: 'not_supported',
          message: 'node daemon has no pipe transport configured (openPipeStream missing); refusing nodePipeOpen',
        },
      };
    }
    if (activePipes.has(input.pipeId)) {
      return invalidInput(`nodePipeOpen pipeId is already active: ${JSON.stringify(input.pipeId)}`);
    }
    if (isDisposed()) {
      return { ok: false, error: { code: 'aborted', message: 'server disposed' } };
    }
    if (isDraining()) {
      return { ok: false, error: drainingRejection('pipe processes') };
    }

    const pipe = newPipe(input.pipeId, input.detachable);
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
    const streamPromise = Promise.resolve(openPipeStream(input.pipeId, pipe.controller.signal));
    void streamPromise.then(
      (late) => {
        if (handshakeDone || activePipes.get(input.pipeId) !== pipe) late.destroy();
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

    if (settled || activePipes.get(input.pipeId) !== pipe || isDisposed()) {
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
    const childEnv = getShellEnv(shellEnv, input.env, true);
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

    if (settled || activePipes.get(input.pipeId) !== pipe) {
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
