import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context';
import type { FileChange, FileError } from '@earendil-works/pi-durable/env';
import {
  isEnvWatchEvent, isEnvWatchOpen, isWatchId,
  type EnvWatchEvent, type EnvWatchHandle, type EnvWatchOpen, type RpcResult,
} from '@helmx/protocol';
import { invalidInput } from './env-rpc-shared.js';
import type { LocalExecutionEnv } from './local-env.js';

interface Subscription {
  cwd: string;
  close(notify?: boolean): Promise<void>;
}

export function createWatchManager(
  leaseEnv: (cwd: string) => { env: LocalExecutionEnv; release(): void },
  send: ((event: EnvWatchEvent) => void) | undefined,
) {
  const describe = ({ code, message, path }: FileError) => ({ code, message, ...(path === undefined ? {} : { path }) });
  const active = new Map<string, Subscription>();

  async function open(input: EnvWatchOpen): Promise<RpcResult<EnvWatchHandle>> {
    if (!isEnvWatchOpen(input)) return invalidInput('Invalid watch request');
    if (!send) return { ok: false, error: { code: 'not_supported', message: 'Watch event channel unavailable' } };
    const emit = send;
    const { watchId, cwd, targets } = input;
    if (active.has(watchId)) return invalidInput('Duplicate watch id');
    if (active.size >= 128) return invalidInput('Too many active watches');
    const lease = leaseEnv(cwd);
    const controller = new AbortController();
    let closing: Promise<void> | undefined;
    // Publish before opening so a stop racing the initial scan can cancel it.
    function close(notify = false): Promise<void> {
      if (closing) return closing;
      closing = (async () => {
        try {
          const result = await opening;
          if (result.ok) await result.value.stop(BACKGROUND_CONTEXT);
        } finally {
          active.delete(watchId);
          lease.release();
        }
      })();
      controller.abort();
      if (notify) emit({ watchId, change: { kind: 'failed', error: { code: 'aborted', message: 'Node environment cleaned up' } } });
      return closing;
    }
    function changed(change: FileChange) {
      if (closing) return;
      const event = { watchId, change: change.kind === 'failed'
        ? { kind: 'failed' as const, error: describe(change.error) }
        : change };
      if (change.kind === 'failed') void close().catch(() => undefined);
      if (isEnvWatchEvent(event)) emit(event);
      else if (change.kind === 'paths') emit({ watchId, change: { kind: 'overflow' } });
      else emit({ watchId, change: { kind: 'failed', error: { code: 'unknown', message: 'Invalid watcher event' } } });
    }
    active.set(watchId, { cwd, close });
    const opening = Promise.resolve().then(() =>
      lease.env.session.watch(targets, changed, withAbortSignal(controller.signal, BACKGROUND_CONTEXT)),
    );
    try {
      const result = await opening;
      if (!result.ok) {
        await close();
        return { ok: false, error: describe(result.error) };
      }
      if (closing) return { ok: false, error: { code: 'aborted', message: 'Watch ended during open' } };
      return { ok: true, value: { mode: result.value.mode } };
    } catch (error) {
      await close().catch(() => undefined);
      throw error;
    }
  }

  async function stop(input: { watchId: string }): Promise<RpcResult<null>> {
    if (Array.isArray(input) || !isWatchId(input.watchId) || Object.keys(input).length !== 1) return invalidInput('Invalid watch id');
    await active.get(input.watchId)?.close();
    return { ok: true, value: null };
  }

  async function closeAll(cwd?: string, notify = false) {
    const matches = [...active.values()].filter(entry => cwd === undefined || entry.cwd === cwd);
    return Promise.allSettled(matches.map(entry => entry.close(notify)));
  }
  return { open, stop, closeAll };
}
