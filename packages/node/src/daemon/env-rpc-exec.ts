/**
 * Remote command execution manager for `NodeEnvRpcServer`: per-exec `AbortController`s,
 * UTF-16 surrogate-safe output chunking, and abort/timeout stdio drain grace.
 */
import { pickDefinedFields, type EnvExecInput, type EnvExecOk, type EnvExecOutputEvent, type RpcResult } from '@helmx/protocol';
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

export function createExecManager({ leaseEnv, onExecOutput, maxOutputChunkChars, abortDrainGraceMs }: ExecManagerOptions) {
  const running = new Map<string, AbortController>();

  const execOnce = async (input: EnvExecInput): Promise<RpcResult<EnvExecOk>> => {
    const { execId, command, cwd, timeout } = input;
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

    let drain: NodeJS.Timeout | undefined;
    let deadline: NodeJS.Timeout | undefined;
    try {
      return await new Promise<RpcResult<EnvExecOk>>((finish, reject) => {
        controller.signal.addEventListener('abort', () => {
          drain = setTimeout(() => finish({
            ok: false, error: { code: 'aborted', message: 'Command aborted (stdio drain grace exceeded)' },
          }), abortDrainGraceMs);
        }, { once: true });
        if (timeout !== undefined && Number.isFinite(timeout) && timeout > 0) {
          deadline = setTimeout(() => {
            controller.abort(new Error('Command timed out'));
            finish({ ok: false, error: { code: 'timeout', message: `Command timed out after ${timeout} seconds` } });
          }, timeout * 1000 + abortDrainGraceMs);
        }
        void lease.env.exec(command, {
          ...pickDefinedFields(input, 'cwd', 'env', 'inheritEnv', 'timeout', 'spill', 'window'),
          onOutput: (text, _ctx, info) => emit(text, info.stream, info.skipped),
        }, controller.signal).then((r) => finish(r.ok ? r : rpcFail(r.error)), reject);
      });
    } finally {
      running.delete(execId);
      lease.release();
      clearTimeout(drain);
      clearTimeout(deadline);
    }
  };

  return {
    execOnce,
    abortExec: (execId: string) => running.get(execId)?.abort(new Error('aborted by hub')),
    abortAll: () => { for (const c of running.values()) c.abort(new Error('connection closed')); },
  };
}
