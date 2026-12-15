/**
 * Node-side remote execution RPC server implementing `NodeEnvRpcFunctions`.
 * Centralizes per-`cwd` LRU `LocalExecutionEnv` caching, disposal/draining guards, and resource cleanup.
 */
import type { Duplex } from 'node:stream';
import type {
  EnvExecOutputEvent,
  NodeEnvRpcFunctions,
  NodePipeOpenInput,
  NodeTunnelOpenInput,
  RpcResult,
} from '@helmx/protocol';
import { createExecManager } from './env-rpc-exec.js';
import { createFileRpcMethods, type FileAndReaderRpcMethods } from './env-rpc-files.js';
import { createPipeHandler } from './env-rpc-pipe.js';
import { createReaderRegistry } from './env-rpc-readers.js';
import { drainingRejection, invalidInput, rpcFail } from './env-rpc-shared.js';
import { createTunnelHandler } from './env-rpc-tunnel.js';
import { LocalExecutionEnv } from './local-env.js';

export interface NodeEnvRpcServerOptions {
  defaultCwd: string;
  onExecOutput?: (event: EnvExecOutputEvent) => void;
  shellEnv?: Record<string, string | undefined>;
  maxOutputChunkChars?: number;
  pathUsage?: { procRoot?: string; platform?: () => string };
  abortDrainGraceMs?: number;
  openTunnelStream?: (tunnelId: string, signal?: AbortSignal) => Promise<Duplex>;
  openPipeStream?: (pipeId: string, signal?: AbortSignal) => Promise<Duplex>;
  detachablePipeGraceMs?: number;
  maxCachedEnvs?: number;
  maxOpenReaders?: number;
  readerIdleTtlMs?: number;
}

export interface NodeEnvRpcServer extends NodeEnvRpcFunctions {
  nodeTunnelOpen(input: NodeTunnelOpenInput): Promise<RpcResult<null>>;
  nodeTunnelAbort(tunnelId: string): Promise<void>;
  nodePipeOpen(input: NodePipeOpenInput): Promise<RpcResult<null>>;
  nodePipeAbort(pipeId: string): Promise<void>;
  dispose(): Promise<void>;
  setDraining(value: boolean): void;
  getActiveExecCount(): number;
  getOpenReaderCount(): number;
  getActiveTunnelCount(): number;
  getBlockingPipeCount(): number;
  getActivePipeCount(): number;
}

const numOpt = (v: unknown, fallback: number, min: number, floor: boolean): number =>
  typeof v === 'number' && Number.isFinite(v) && v >= min ? (floor ? Math.floor(v) : v) : fallback;

export function createNodeEnvRpcServer(options: NodeEnvRpcServerOptions): NodeEnvRpcServer {
  const { defaultCwd, onExecOutput, shellEnv } = options;
  const maxOutputChunkChars = numOpt(options.maxOutputChunkChars, 256 * 1024, 1, true);
  const abortDrainGraceMs = numOpt(options.abortDrainGraceMs, 500, 0, false);
  const maxCachedEnvs = numOpt(options.maxCachedEnvs, 64, 1, true);
  const maxOpenReaders = numOpt(options.maxOpenReaders, 256, 1, true);
  const readerIdleTtlMs = numOpt(options.readerIdleTtlMs, 5 * 60_000, Number.MIN_VALUE, false);

  const envs = new Map<string, LocalExecutionEnv>();
  const activeEnvLeases = new Map<LocalExecutionEnv, number>();
  let disposed = false;
  let draining = false;

  const evictOneIdleEnv = (): boolean => {
    for (const [key, env] of envs.entries()) {
      if (env.hasActiveRunners() || (activeEnvLeases.get(env) ?? 0) > 0) continue;
      envs.delete(key);
      return true;
    }
    return false;
  };

  const envFor = (cwd?: string): LocalExecutionEnv => {
    if (disposed) throw Object.assign(new Error('server disposed'), { code: 'aborted' });
    const base = cwd ?? defaultCwd;
    let env = envs.get(base);
    if (env !== undefined) {
      envs.delete(base);
      envs.set(base, env);
      return env;
    }
    if (envs.size >= maxCachedEnvs) evictOneIdleEnv();
    env = new LocalExecutionEnv({ cwd: base, ...(shellEnv ? { shellEnv: shellEnv as NodeJS.ProcessEnv } : {}) });
    envs.set(base, env);
    return env;
  };

  const leaseEnv = (cwd?: string) => {
    const env = envFor(cwd);
    activeEnvLeases.set(env, (activeEnvLeases.get(env) ?? 0) + 1);
    return {
      env,
      release: (): void => {
        const count = activeEnvLeases.get(env) ?? 0;
        if (count <= 1) activeEnvLeases.delete(env);
        else activeEnvLeases.set(env, count - 1);
        while (envs.size > maxCachedEnvs && evictOneIdleEnv()) { /* keep evicting */ }
      },
    };
  };

  const readers = createReaderRegistry({ maxOpenReaders, readerIdleTtlMs, isDisposed: () => disposed });
  const execs = createExecManager({ leaseEnv, onExecOutput, maxOutputChunkChars, abortDrainGraceMs });
  const tunnels = createTunnelHandler({ openTunnelStream: options.openTunnelStream, isDisposed: () => disposed, isDraining: () => draining });
  const pipes = createPipeHandler({
    openPipeStream: options.openPipeStream,
    shellEnv,
    isDisposed: () => disposed,
    isDraining: () => draining,
    detachableGraceMs: options.detachablePipeGraceMs,
  });
  const files = createFileRpcMethods({ envFor, readers, pathUsage: options.pathUsage });
  const pendingOperations = new Set<Promise<unknown>>();

  const guardRpc = <TInput, TOutput>(
    original: (input: TInput) => Promise<RpcResult<TOutput>>,
    admit: { drainingWhat?: string; tracker?: <T>(promise: Promise<T>) => Promise<T> } = {},
  ): ((input: TInput) => Promise<RpcResult<TOutput>>) =>
    async (input) => {
      if (disposed) return { ok: false, error: { code: 'aborted', message: 'server disposed' } };
      if (!input || typeof input !== 'object' || Array.isArray(input)) return invalidInput('RPC input must be an object');
      if (admit.drainingWhat !== undefined && draining) return { ok: false, error: drainingRejection(admit.drainingWhat) };
      const op = Promise.resolve().then(() =>
        admit.drainingWhat === undefined && disposed
          ? { ok: false as const, error: { code: 'aborted' as const, message: 'server disposed' } }
          : original(input),
      );
      const tracked = admit.tracker !== undefined ? admit.tracker(op) : op;
      pendingOperations.add(tracked);
      try {
        return await tracked;
      } catch (error) {
        return rpcFail(error);
      } finally {
        pendingOperations.delete(tracked);
      }
    };

  const guardedFiles = Object.fromEntries(
    Object.entries(files).map(([k, fn]) => [k, guardRpc(fn as (input: unknown) => Promise<RpcResult<unknown>>)]),
  ) as FileAndReaderRpcMethods;

  let disposal: Promise<void> | undefined;
  const dispose = (): Promise<void> => {
    if (disposal) return disposal;
    disposed = true;
    disposal = (async () => {
      readers.stopSweeper();
      execs.abortAll();
      tunnels.destroyAllTunnels();
      pipes.destroyAllPipes();
      await Promise.allSettled([...pendingOperations, ...execs.getExecWaiters(), ...tunnels.getTunnelWaiters(), ...pipes.getPipeWaiters()]);
      const readerSettled = await readers.closeAll();
      execs.clearRunning();
      const envList = [...envs.values()];
      envs.clear();
      activeEnvLeases.clear();
      const envSettled = await Promise.allSettled(envList.map((env) => env.cleanup()));
      const failures = [...readerSettled, ...envSettled]
        .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
        .map((r) => r.reason);
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, 'failed to dispose node env RPC server');
    })();
    return disposal;
  };

  return {
    ...guardedFiles,
    envExec: guardRpc(execs.execOnce, { drainingWhat: 'commands', tracker: execs.trackExec }),
    envAbortExec: async (execId) => execs.abortExec(execId),
    envCleanup: async (cwd) => {
      if (disposed) throw Object.assign(new Error('server disposed, rejecting envCleanup'), { code: 'aborted' });
      if (draining) {
        throw Object.assign(
          new Error('daemon is draining (upgrade in progress), rejecting envCleanup (would kill in-flight commands of all sessions sharing the cwd)'),
          { code: 'node_draining' },
        );
      }
      await Promise.all([...envs.values()].filter((e) => cwd === undefined || e.cwd === cwd).map((e) => e.cleanup().catch(() => undefined)));
    },
    nodeTunnelOpen: guardRpc((input: NodeTunnelOpenInput) => tunnels.nodeTunnelOpen(input), { drainingWhat: 'tunnels' }),
    nodeTunnelAbort: tunnels.nodeTunnelAbort,
    nodePipeOpen: guardRpc((input: NodePipeOpenInput) => pipes.nodePipeOpen(input), { drainingWhat: 'pipe processes' }),
    nodePipeAbort: pipes.nodePipeAbort,
    dispose,
    setDraining: (value) => { draining = value === true; if (draining) pipes.teardownDetachablePipes(); },
    getActiveExecCount: () => execs.getActiveExecCount(),
    getOpenReaderCount: () => readers.getOpenReaderCount(),
    getActiveTunnelCount: () => tunnels.getActiveTunnelCount(),
    getBlockingPipeCount: () => pipes.getBlockingPipeCount(),
    getActivePipeCount: () => pipes.getActivePipeCount(),
  };
}
