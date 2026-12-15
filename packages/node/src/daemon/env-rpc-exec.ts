/**
 * Remote command execution manager for `NodeEnvRpcServer`: per-exec `AbortController`s,
 * UTF-16 surrogate-safe output chunking, and abort/timeout stdio drain grace.
 */
import type { EnvExecInput, EnvExecOk, EnvExecOutputEvent, RpcResult } from '@helmx/protocol';
import { invalidInput, rpcFail } from './env-rpc-shared.js';
import type { LocalExecutionEnv } from './local-env.js';

const safeChunkEnd = (text: string, offset: number, limit: number): number => {
  const desired = Math.min(offset + Math.max(limit, 1), text.length);
  if (desired >= text.length) return text.length;
  const code = text.charCodeAt(desired - 1);
  return code >= 0xd800 && code <= 0xdbff ? (desired - 1 > offset ? desired - 1 : desired + 1) : desired;
};

export interface EnvLease {
  env: LocalExecutionEnv;
  release(): void;
}

export interface ExecManagerOptions {
  leaseEnv: (cwd?: string) => EnvLease;
  onExecOutput?: (event: EnvExecOutputEvent) => void;
  maxOutputChunkChars: number;
  abortDrainGraceMs: number;
}

export interface ExecManager {
  execOnce(input: EnvExecInput): Promise<RpcResult<EnvExecOk>>;
  trackExec<T>(promise: Promise<T>): Promise<T>;
  abortExec(execId: string): void;
  abortAll(): void;
  clearRunning(): void;
  getExecWaiters(): Set<Promise<unknown>>;
  getActiveExecCount(): number;
}

export function createExecManager({ leaseEnv, onExecOutput, maxOutputChunkChars, abortDrainGraceMs }: ExecManagerOptions): ExecManager {
  const running = new Map<string, AbortController>();
  const execWaiters = new Set<Promise<unknown>>();

  const trackExec = <T>(promise: Promise<T>): Promise<T> => {
    execWaiters.add(promise);
    void promise.finally(() => execWaiters.delete(promise)).catch(() => undefined);
    return promise;
  };

  const execOnce = async (input: EnvExecInput): Promise<RpcResult<EnvExecOk>> => {
    const { execId, command, cwd, timeout, spill, window } = input;
    if (typeof execId !== 'string' || execId.length === 0 || execId.length > 128) return invalidInput(`Invalid execId: ${JSON.stringify(execId)}`);
    if (running.has(execId)) return invalidInput(`Duplicate execId in flight: ${JSON.stringify(execId)}`);

    const lease = leaseEnv(cwd);
    const controller = new AbortController();
    running.set(execId, controller);
    const emit = (text: string, stream: 'stdout' | 'stderr', skipped?: EnvExecOutputEvent['skipped']): void => {
      if (!onExecOutput) return;
      for (let offset = 0; offset < text.length; ) {
        const end = safeChunkEnd(text, offset, maxOutputChunkChars);
        onExecOutput({ execId, text: text.slice(offset, end), stream, ...(offset === 0 && skipped ? { skipped } : {}) });
        offset = end;
      }
    };

    let settled = false;
    let resolveRpc!: (result: RpcResult<EnvExecOk>) => void;
    const drainTimers = new Set<NodeJS.Timeout>();
    const finish = (result: RpcResult<EnvExecOk>): void => {
      if (settled) return;
      settled = true;
      resolveRpc(result);
    };
    const promise = new Promise<RpcResult<EnvExecOk>>((resolve) => { resolveRpc = resolve; });

    controller.signal.addEventListener('abort', () => {
      if (!settled) drainTimers.add(setTimeout(() => finish({ ok: false, error: { code: 'aborted', message: 'Command aborted (stdio drain grace exceeded)' } }), abortDrainGraceMs));
    }, { once: true });

    if (timeout !== undefined && Number.isFinite(timeout) && timeout > 0) {
      drainTimers.add(setTimeout(() => {
        if (settled) return;
        controller.abort(new Error('Command timed out'));
        finish({ ok: false, error: { code: 'timeout', message: `Command timed out after ${timeout} seconds` } });
      }, timeout * 1000 + abortDrainGraceMs));
    }

    try {
      void lease.env.exec(command, {
        ...(cwd === undefined ? {} : { cwd }),
        ...(input.env === undefined ? {} : { env: input.env }),
        ...(input.inheritEnv === undefined ? {} : { inheritEnv: input.inheritEnv }),
        ...(timeout === undefined ? {} : { timeout }),
        ...(spill === undefined ? {} : { spill }),
        ...(window === undefined ? {} : { window }),
        onOutput: (text, info) => emit(text, info.stream, info.skipped),
      }, controller.signal).then(
        (v) => finish(v.ok ? { ok: true, value: v.value } : rpcFail(v.error)),
        (e: unknown) => finish(rpcFail(e)),
      );
      return await promise;
    } finally {
      running.delete(execId);
      lease.release();
      for (const timer of drainTimers) clearTimeout(timer);
      drainTimers.clear();
    }
  };

  return {
    execOnce,
    trackExec,
    abortExec: (execId) => running.get(execId)?.abort(new Error('aborted by hub')),
    abortAll: () => { for (const c of running.values()) c.abort(new Error('connection closed')); },
    clearRunning: () => running.clear(),
    getExecWaiters: () => execWaiters,
    getActiveExecCount: () => execWaiters.size,
  };
}
