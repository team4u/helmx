/**
 * Reverse WebSocket tunnel client handshake (`/ws/node-tunnel`):
 * opens a dedicated WS stream bound to the active daemon generation, authenticates with
 * `{ nodeId, token, tunnelId }`, validates the first `NodeTunnelControl` frame (`type === 'ok'`),
 * and yields a Node `Duplex` stream via `openNodeWsStream`.
 */

import type { Duplex } from 'node:stream';
import { openNodeWsStream } from './ws-stream-client.js';

export interface OpenNodeTunnelOptions {
  tunnelWsUrl: string;
  nodeId: string;
  token: string;
  tunnelId: string;
  isGenerationActive: () => boolean;
  signal?: AbortSignal;
}

export function openNodeTunnelStream(options: OpenNodeTunnelOptions): Promise<Duplex> {
  const { tunnelWsUrl, nodeId, token, tunnelId, isGenerationActive, signal } = options;
  return openNodeWsStream({
    label: 'tunnel',
    wsUrl: tunnelWsUrl,
    helloPayload: { nodeId, token, tunnelId },
    isGenerationActive,
    ...(signal !== undefined ? { signal } : {}),
    mapRejectionCode: ({ type }) => (type === 'timeout' ? 'timeout' : 'invalid'),
  });
}
