import { errorMessageOf } from '@helmx/protocol';
import type { Duplex } from 'node:stream';
import type { RpcEnvError, RpcResult } from '@helmx/protocol';

export type RpcErrorCode = RpcEnvError['code'];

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
  return { code: 'unknown', message: errorMessageOf(error) };
};

export const rpcFail = <T>(error: unknown): RpcResult<T> => ({ ok: false, error: toRpcError(error) });

export const invalidInput = (message: string): { ok: false; error: RpcEnvError } => ({ ok: false, error: { code: 'invalid', message } });

export const safeDestroyDuplex = (duplex: Duplex | undefined): void => {
  if (duplex === undefined || duplex.destroyed) return;
  duplex.once('error', () => undefined);
  try {
    void Promise.resolve(duplex.destroy()).catch(() => undefined);
  } catch {
    // Ignore sync throw.
  }
};
