/**
 * Unified reverse WebSocket stream client handshake shared by `/ws/node-pipe` and `/ws/node-tunnel`:
 * dials Hub WS URL, sends JSON hello, validates `{ type: 'ok' }` (64 KiB cap, connect/frame timers),
 * enforces active connection generation & AbortSignal, and yields a Duplex.
 */
import type { Duplex } from 'node:stream';
import { WebSocket, createWebSocketStream } from 'ws';
import { isJsonObject, NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES } from '@helmx/protocol';
import { attachWsKeepalive, decodeWsRawData } from '@helmx/env-io';

const CONNECT_TIMEOUT_MS = 10_000;
const FIRST_FRAME_TIMEOUT_MS = 15_000;
const FIRST_FRAME_MAX_BYTES = 64 * 1024;

export interface OpenNodeWsStreamOptions {
  readonly label: 'pipe' | 'tunnel';
  readonly wsUrl: string;
  readonly id: string;
  readonly nodeId: string;
  readonly token: string;
  readonly isGenerationActive: () => boolean;
  readonly signal?: AbortSignal;
}

const codedError = (message: string, code: string): Error => Object.assign(new Error(message), { code });

export function openNodeWsStream(options: OpenNodeWsStreamOptions): Promise<Duplex> {
  const { label, wsUrl, id, nodeId, token, isGenerationActive, signal } = options;
  const pipe = label === 'pipe';
  const helloPayload = pipe ? { pipeId: id, nodeId, token } : { nodeId, token, tunnelId: id };
  const retired = () => codedError(`${label} transport unavailable (connection generation retired)`, 'aborted');
  const cancelled = () => codedError(`${label} handshake aborted`, 'aborted');
  if (!isGenerationActive()) return Promise.reject(retired());
  if (signal?.aborted) return Promise.reject(cancelled());

  return new Promise<Duplex>((resolve, reject) => {
    const ws = pipe ? new WebSocket(wsUrl, { maxPayload: 1024 * 1024 }) : new WebSocket(wsUrl);
    const timeout = (stage: string, ms: number) => setTimeout(() => fail(codedError(`${label} ${stage} timed out after ${ms}ms`, 'timeout')), ms);
    const connectTimer = timeout('WS connect', CONNECT_TIMEOUT_MS);
    const frameTimer = timeout('control frame', FIRST_FRAME_TIMEOUT_MS);
    const onAbort = () => fail(cancelled());
    const onClose = () => fail(codedError(`${label} WebSocket closed before handshake completed`, 'aborted'));
    const onOpen = () => {
      clearTimeout(connectTimer);
      try { ws.send(JSON.stringify(helloPayload)); } catch (error) { fail(error); }
    };

    function detach() {
      clearTimeout(connectTimer);
      clearTimeout(frameTimer);
      signal?.removeEventListener('abort', onAbort);
      ws.off('open', onOpen).off('message', onMessage).off('close', onClose).off('error', fail);
    }

    function fail(error: unknown) {
      detach();
      const terminate = () => { try { ws.terminate(); } catch { /* already destroyed */ } };
      ws.once('error', terminate);
      if (signal?.aborted) terminate();
      else try { ws.close(); } catch { terminate(); }
      reject(error);
    }

    function onMessage(raw: unknown) {
      let frame: unknown;
      try {
        frame = JSON.parse(decodeWsRawData(raw, FIRST_FRAME_MAX_BYTES));
      } catch (error) {
        const limited = isJsonObject(error) && error.code === 'invalid';
        return fail(codedError(limited ? `${label} control frame exceeds 64KiB limit` : `${label} control frame is not valid JSON`, 'invalid'));
      }
      if (!isJsonObject(frame) || typeof frame.type !== 'string') return fail(codedError(`${label} control frame is not a JSON object`, 'invalid'));
      if (frame.type !== 'ok') {
        const detail = typeof frame.message === 'string' ? frame.message : JSON.stringify(frame).slice(0, 200);
        const reason = pipe ? frame.code : frame.type;
        const code = reason === 'timeout' || (pipe && reason === 'permission_denied') ? reason : 'invalid';
        return fail(codedError(`${label} handshake rejected: ${detail}`, code));
      }
      if (signal?.aborted) return onAbort();
      if (!isGenerationActive()) return fail(retired());
      // Transfer ownership synchronously. The next message can already contain binary frames.
      detach();
      attachWsKeepalive(ws);
      resolve(pipe ? createWebSocketStream(ws, { highWaterMark: NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES }) : createWebSocketStream(ws));
    }

    ws.once('open', onOpen).once('message', onMessage).once('close', onClose).once('error', fail);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
