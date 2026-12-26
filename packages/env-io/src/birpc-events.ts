/** The two directions share a wire format. Each endpoint owns its rejection and teardown policy. */
import { isJsonObject } from '@helmx/protocol';
import { decodeWsRawData } from './pipe-framing.js';

type Listener = (data: unknown) => void;
interface MessageSocket {
  on(event: 'message', listener: Listener): unknown;
  off(event: 'message', listener: Listener): unknown;
}

export function createSocketBirpcEvents(
  socket: MessageSocket,
  invalid: (message: string, kind: 'size' | 'json' | 'frame') => void,
  options: { maxBytes?: () => number | undefined; onDispatchError?: (err: unknown) => void } = {},
) {
  const wrappers = new Map<Listener, Listener>();
  return {
    on(callback: Listener) {
      const wrapper = (raw: unknown) => {
        let text: string;
        try { text = decodeWsRawData(raw, options.maxBytes?.()); } catch (error) {
          const oversized = error instanceof Error && error.message.startsWith('frame exceeds');
          return invalid('received unsupported WebSocket frame payload', oversized ? 'size' : 'json');
        }
        let parsed: unknown;
        try { parsed = JSON.parse(text); } catch { return invalid(`received invalid JSON frame (length=${text.length})`, 'json'); }
        if (!isJsonObject(parsed)) return invalid('received invalid RPC frame', 'frame');
        const dispatch = callback(parsed);
        if (options.onDispatchError) void Promise.resolve(dispatch).catch(options.onDispatchError);
      };
      wrappers.set(callback, wrapper);
      socket.on('message', wrapper);
    },
    off(callback: Listener) {
      const wrapper = wrappers.get(callback);
      if (wrapper === undefined) return;
      wrappers.delete(callback);
      socket.off('message', wrapper);
    },
  };
}
