/**
 * Shared RPC error envelope, validation, WS frame, and reverse-stream handshake helpers
 * shared across `env-rpc-server`, `env-rpc-files`, `env-rpc-tunnel`, `env-rpc-pipe`, and `birpc-events`.
 */
import type { Duplex } from 'node:stream';
import type { RpcEnvError, RpcResult } from '@helmx/protocol';

export type RpcErrorCode = RpcEnvError['code'];
export { decodeWsRawData } from '@helmx/env-io';

export const drainingRejection = (what: string): RpcEnvError => ({
  code: 'node_draining',
  message: `daemon is draining (upgrade in progress), rejecting new ${what}`,
});

export const toRpcError = (error: unknown): RpcEnvError => {
  const anyError = error as { code?: string; message?: string; spillPath?: string } | null;
  if (anyError && typeof anyError === 'object' && anyError.code && anyError.message !== undefined) {
    return {
      code: anyError.code as RpcErrorCode,
      message: anyError.message,
      ...(anyError.spillPath !== undefined ? { spillPath: anyError.spillPath } : {}),
    };
  }
  return { code: 'unknown', message: error instanceof Error ? error.message : String(error) };
};

export const rpcFail = <T>(error: unknown): RpcResult<T> => ({ ok: false, error: toRpcError(error) });

export const invalidInput = <T>(message: string): RpcResult<T> => ({ ok: false, error: { code: 'invalid', message } });

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

export const safeDestroyDuplex = (duplex: Duplex | undefined): void => {
  if (duplex === undefined || duplex.destroyed) return;
  duplex.once('error', () => undefined);
  try {
    void Promise.resolve(duplex.destroy()).catch(() => undefined);
  } catch {
    // Ignore sync throw.
  }
};

/** Budgeted single-settlement RPC operation handle (shared by tunnel & pipe open handshakes). */
export interface BudgetedRpcOp {
  readonly promise: Promise<RpcResult<null>>;
  readonly isSettled: () => boolean;
  settleOnce(result: RpcResult<null>): void;
}

export function createBudgetedRpcOp(timeoutMs: number, onTimeout: () => void, unref = false): BudgetedRpcOp {
  let settled = false;
  let resolveRpc!: (result: RpcResult<null>) => void;
  const promise = new Promise<RpcResult<null>>((resolve) => { resolveRpc = resolve; });
  const timer = setTimeout(() => onTimeout(), timeoutMs);
  if (unref) timer.unref?.();
  return {
    promise,
    isSettled: () => settled,
    settleOnce(result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveRpc(result);
    },
  };
}

/**
 * Race a reverse-WS stream opener against an `AbortSignal`, destroying any late-arriving
 * `Duplex` if the handshake has already been cancelled or superseded (`isStale()`).
 */
export async function raceStreamHandshake(
  open: () => Promise<Duplex>,
  signal: AbortSignal,
  abortMessage: string,
  isStale: () => boolean,
): Promise<Duplex> {
  let done = false;
  const streamPromise = Promise.resolve(open());
  void streamPromise.then((late) => { if (done || isStale()) late.destroy(); }, () => undefined);
  let onAbort: (() => void) | undefined;
  try {
    return await new Promise<Duplex>((resolve, reject) => {
      onAbort = () => reject(Object.assign(new Error(abortMessage), { code: 'aborted' }));
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
      streamPromise.then(resolve, reject);
    });
  } finally {
    done = true;
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort);
  }
}
