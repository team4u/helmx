/**
 * Unified reverse WebSocket stream client handshake shared by `/ws/node-pipe` and `/ws/node-tunnel`:
 * dials Hub WS URL, sends JSON hello, validates `{ type: 'ok' }` (64 KiB cap, connect/frame timers),
 * enforces active connection generation & AbortSignal, and yields a Duplex.
 */
import type { Duplex } from 'node:stream';
import { WebSocket, createWebSocketStream, type ClientOptions } from 'ws';
import { attachWsKeepalive, decodeWsRawData } from '@helmx/env-io';

const CONNECT_TIMEOUT_MS = 10_000;
const FIRST_FRAME_TIMEOUT_MS = 15_000;
const FIRST_FRAME_MAX_BYTES = 64 * 1024;

export interface OpenNodeWsStreamOptions {
  readonly label: 'pipe' | 'tunnel';
  readonly wsUrl: string;
  readonly helloPayload: Record<string, string>;
  readonly isGenerationActive: () => boolean;
  readonly signal?: AbortSignal;
  readonly wsOptions?: ClientOptions;
  readonly streamHighWaterMark?: number;
  readonly keepaliveIntervalMs?: number;
  readonly keepaliveMaxMissedPongs?: number;
  readonly mapRejectionCode: (record: { type: string; code?: unknown }) => string;
}

const codedError = (message: string, code: string): Error => Object.assign(new Error(message), { code });

export function openNodeWsStream(options: OpenNodeWsStreamOptions): Promise<Duplex> {
  const {
    label, wsUrl, helloPayload, isGenerationActive, signal, wsOptions,
    streamHighWaterMark, keepaliveIntervalMs, keepaliveMaxMissedPongs, mapRejectionCode,
  } = options;
  if (!isGenerationActive()) return Promise.reject(codedError(`${label} transport unavailable (connection generation retired)`, 'aborted'));
  if (signal?.aborted) return Promise.reject(codedError(`${label} handshake aborted`, 'aborted'));

  return new Promise<Duplex>((resolve, reject) => {
    let settled = false;
    let ws: WebSocket | undefined;
    let connectTimer: NodeJS.Timeout | undefined;
    let frameTimer: NodeJS.Timeout | undefined;

    const terminateQuietly = (): void => { try { ws?.terminate(); } catch { /* already destroyed */ } };
    const closeOrTerminate = (forceTerminate: boolean): void => {
      ws?.once('error', terminateQuietly);
      if (forceTerminate) { terminateQuietly(); return; }
      try { ws?.close(); } catch { terminateQuietly(); }
    };

    const detachHandshake = (): void => {
      if (frameTimer !== undefined) clearTimeout(frameTimer);
      if (connectTimer !== undefined) clearTimeout(connectTimer);
      signal?.removeEventListener('abort', onAbort);
      ws?.removeListener('message', onMessage);
      ws?.removeListener('error', guardError);
      ws?.removeListener('close', onClose);
    };

    const fail = (error?: Error): void => {
      if (settled) return;
      settled = true;
      detachHandshake();
      ws?.removeAllListeners('open');
      closeOrTerminate(signal?.aborted === true);
      reject(error ?? codedError(`${label} WebSocket closed before handshake completed`, 'aborted'));
    };

    const guardError = (err: Error): void => { if (settled) terminateQuietly(); else fail(err); };
    const onAbort = (): void => fail(codedError(`${label} handshake aborted`, 'aborted'));
    const onClose = (): void => fail();

    const onMessage = (raw: unknown): void => {
      if (settled) return;
      let frame: unknown;
      try {
        frame = JSON.parse(decodeWsRawData(raw, FIRST_FRAME_MAX_BYTES));
      } catch (err) {
        const isLimit = (err as { code?: unknown } | null)?.code === 'invalid';
        fail(codedError(isLimit ? `${label} control frame exceeds 64KiB limit` : `${label} control frame is not valid JSON`, 'invalid'));
        return;
      }
      const record = frame as { type?: unknown; code?: unknown; message?: unknown } | null;
      if (frame === null || typeof frame !== 'object' || typeof record?.type !== 'string') {
        fail(codedError(`${label} control frame is not a JSON object`, 'invalid'));
        return;
      }
      if (record.type === 'ok') {
        if (!isGenerationActive() || signal?.aborted) {
          fail(codedError(signal?.aborted ? `${label} handshake aborted` : `${label} transport unavailable (connection generation retired)`, 'aborted'));
          return;
        }
        detachHandshake();
        settled = true;
        attachWsKeepalive(ws!, {
          ...(keepaliveIntervalMs !== undefined ? { intervalMs: keepaliveIntervalMs } : {}),
          ...(keepaliveMaxMissedPongs !== undefined ? { maxMissedPongs: keepaliveMaxMissedPongs } : {}),
        });
        resolve(streamHighWaterMark !== undefined ? createWebSocketStream(ws!, { highWaterMark: streamHighWaterMark }) : createWebSocketStream(ws!));
        return;
      }
      detachHandshake();
      settled = true;
      closeOrTerminate(false);
      const detail = typeof record.message === 'string' ? record.message : JSON.stringify(frame).slice(0, 200);
      reject(codedError(`${label} handshake rejected: ${detail}`, mapRejectionCode({ type: record.type, code: record.code })));
    };

    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener('abort', onAbort, { once: true });
    connectTimer = setTimeout(() => fail(codedError(`${label} WS connect timed out after ${CONNECT_TIMEOUT_MS}ms`, 'timeout')), CONNECT_TIMEOUT_MS);
    frameTimer = setTimeout(() => fail(codedError(`${label} control frame timed out after ${FIRST_FRAME_TIMEOUT_MS}ms`, 'timeout')), FIRST_FRAME_TIMEOUT_MS);

    try {
      ws = wsOptions !== undefined ? new WebSocket(wsUrl, wsOptions) : new WebSocket(wsUrl);
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)));
      return;
    }

    ws.on('error', guardError);
    ws.once('open', () => {
      if (connectTimer !== undefined) { clearTimeout(connectTimer); connectTimer = undefined; }
      if (!settled) ws!.send(JSON.stringify(helloPayload));
    });
    ws.on('message', onMessage);
    ws.once('close', onClose);
  });
}
