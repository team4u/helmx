/**
 * Node-side remote execution RPC server implementing `NodeEnvRpcFunctions`.
 * Centralizes per-`cwd` LRU `LocalExecutionEnv` caching, disposal/draining guards, and resource cleanup.
 */
import type { Duplex } from 'node:stream';
import type {
  EnvExecOutputEvent,
  EnvWatchEvent,
  NodeEnvRpcFunctions,
  NodePipeOpenInput,
  NodeTunnelOpenInput,
  RpcResult,
} from '@helmx/protocol';
import { createWatchManager } from './env-rpc-watch.js';
import { createExecManager } from './env-rpc-exec.js';
import { createFileRpcMethods, type FileAndReaderRpcMethods } from './env-rpc-files.js';
import { createPipeHandler } from './env-rpc-pipe.js';
import { createReaderRegistry } from './env-rpc-readers.js';
import { drainingRejection, invalidInput, rpcFail } from './env-rpc-shared.js';
import { createTunnelHandler } from './env-rpc-tunnel.js';
import { LocalExecutionEnv } from './local-env.js';

export interface NodeEnvRpcServerOptions {
  defaultCwd: string;
  onWatchEvent?: (event: EnvWatchEvent) => void;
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
  envWatchOpen: NonNullable<NodeEnvRpcFunctions['envWatchOpen']>;
  envWatchStop: NonNullable<NodeEnvRpcFunctions['envWatchStop']>;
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

  const envs = new Map<string, { env: LocalExecutionEnv; leases: number }>();
  let disposed = false;
  let draining = false;

  const evictOneIdleEnv = (): boolean => {
    for (const [key, { env, leases }] of envs) {
      if (leases > 0 || env.hasActiveRunners()) continue;
      envs.delete(key);
      return true;
    }
    return false;
  };

  const cacheEntryFor = (cwd?: string) => {
    if (disposed) throw Object.assign(new Error('server disposed'), { code: 'aborted' });
    const base = cwd ?? defaultCwd;
    let entry = envs.get(base);
    if (entry) {
      envs.delete(base);
    } else {
      if (envs.size >= maxCachedEnvs) evictOneIdleEnv();
      entry = { env: new LocalExecutionEnv({ cwd: base, shellEnv }), leases: 0 };
    }
    envs.set(base, entry);
    return entry;
  };

  const leaseEnv = (cwd?: string) => {
    const entry = cacheEntryFor(cwd);
    entry.leases += 1;
    return {
      env: entry.env,
      release: (): void => {
        entry.leases -= 1;
        while (envs.size > maxCachedEnvs && evictOneIdleEnv()) { /* keep evicting */ }
      },
    };
  };

  const watches = createWatchManager(leaseEnv, options.onWatchEvent);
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
  const files = createFileRpcMethods({ envFor: (cwd) => cacheEntryFor(cwd).env, readers, pathUsage: options.pathUsage });
  const pendingOperations = new Map<Promise<unknown>, 'commands' | 'tunnels' | 'pipe processes' | 'watches' | undefined>();

  const guardRpc = <TInput, TOutput>(
    original: (input: TInput) => Promise<RpcResult<TOutput>>,
    drainingWhat?: 'commands' | 'tunnels' | 'pipe processes' | 'watches',
  ): ((input: TInput) => Promise<RpcResult<TOutput>>) =>
    async (input) => {
      if (disposed) return { ok: false, error: { code: 'aborted', message: 'server disposed' } };
      if (!input || typeof input !== 'object' || Array.isArray(input)) return invalidInput('RPC input must be an object');
      if (drainingWhat !== undefined && draining) return { ok: false, error: drainingRejection(drainingWhat) };
      const op = Promise.resolve().then(() =>
        (drainingWhat === undefined || drainingWhat === 'watches') && disposed
          ? { ok: false as const, error: { code: 'aborted' as const, message: 'server disposed' } }
          : original(input),
      );
      pendingOperations.set(op, drainingWhat);
      try {
        return await op;
      } catch (error) {
        return rpcFail(error);
      } finally {
        pendingOperations.delete(op);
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
      const watchSettled = await watches.closeAll();
      await Promise.allSettled(pendingOperations.keys());
      const readerSettled = await readers.closeAll();
      const envList = Array.from(envs.values(), ({ env }) => env);
      envs.clear();
      const envSettled = await Promise.allSettled(envList.map((env) => env.cleanup()));
      const failures = [...watchSettled, ...readerSettled, ...envSettled]
        .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
        .map((r) => r.reason);
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, 'failed to dispose node env RPC server');
    })();
    return disposal;
  };

  return {
    ...guardedFiles,
    envWatchOpen: guardRpc(watches.open, 'watches'),
    envWatchStop: guardRpc(watches.stop),
    envExec: guardRpc(execs.execOnce, 'commands'),
    envAbortExec: async (execId) => execs.abortExec(execId),
    envCleanup: async (cwd) => {
      if (disposed) throw Object.assign(new Error('server disposed, rejecting envCleanup'), { code: 'aborted' });
      if (draining) {
        throw Object.assign(
          new Error('daemon is draining (upgrade in progress), rejecting envCleanup (would kill in-flight commands of all sessions sharing the cwd)'),
          { code: 'node_draining' },
        );
      }
      const closed = await watches.closeAll(cwd, true);
      for (const result of closed) if (result.status === 'rejected') throw result.reason;
      const targets = Array.from(envs.values(), ({ env }) => env).filter((env) => cwd === undefined || env.cwd === cwd);
      await Promise.all(targets.map((env) => env.cleanup().catch(() => undefined)));
    },
    nodeTunnelOpen: guardRpc((input: NodeTunnelOpenInput) => tunnels.nodeTunnelOpen(input), 'tunnels'),
    nodeTunnelAbort: tunnels.nodeTunnelAbort,
    nodePipeOpen: guardRpc((input: NodePipeOpenInput) => pipes.nodePipeOpen(input), 'pipe processes'),
    nodePipeAbort: pipes.nodePipeAbort,
    dispose,
    setDraining: (value) => { draining = value === true; if (draining) pipes.teardownDetachablePipes(); },
    getActiveExecCount: () => [...pendingOperations.values()].filter((what) => what === 'commands').length,
    getOpenReaderCount: () => readers.getOpenReaderCount(),
    getActiveTunnelCount: () => tunnels.getActiveTunnelCount(),
    getBlockingPipeCount: () => pipes.getBlockingPipeCount(),
    getActivePipeCount: () => pipes.getActivePipeCount(),
  };
}
