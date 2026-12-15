import assert from 'node:assert/strict';
import http from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { createBirpc, type BirpcReturn } from 'birpc';
import type {
  EnvExecOutputEvent,
  NodeEnvRpcFunctions,
  NodeHeartbeatInput,
  NodeRegisterInput,
  NodeRegisterResult,
} from '@helmx/protocol';

export interface FakeHubLocal {
  register(input: NodeRegisterInput): NodeRegisterResult | Promise<NodeRegisterResult>;
  heartbeat(nodeId: string, input?: NodeHeartbeatInput): boolean | Promise<boolean>;
  onEnvExecOutput(event: EnvExecOutputEvent): void;
}

export interface FakeHub {
  url: string;
  port: number;
  registrations: NodeRegisterInput[];
  heartbeats: { nodeId: string; input?: NodeHeartbeatInput }[];
  openSockets: ReadonlySet<WebSocket>;
  nodeRpc(): BirpcReturn<NodeEnvRpcFunctions, FakeHubLocal> | undefined;
  disconnectAll(): void;
  close(): Promise<void>;
}

export type ExtraUpgradeHandler = (pathname: string, req: http.IncomingMessage, socket: Duplex, head: Buffer) => boolean;

export async function startFakeHub(options: { local: FakeHubLocal; port?: number; extraUpgrade?: ExtraUpgradeHandler }): Promise<FakeHub> {
  const registrations: NodeRegisterInput[] = [];
  const heartbeats: { nodeId: string; input?: NodeHeartbeatInput }[] = [];
  const openSockets = new Set<WebSocket>();
  let nodeRpc: BirpcReturn<NodeEnvRpcFunctions, FakeHubLocal> | undefined;

  const server = http.createServer((_req, res) => { res.writeHead(404).end(); });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    let url: URL;
    try { url = new URL(req.url ?? '/', 'http://localhost'); } catch { socket.destroy(); return; }
    if (url.pathname !== '/ws/node') {
      if (options.extraUpgrade?.(url.pathname, req, socket, head)) return;
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      openSockets.add(ws);
      const rpc = createBirpc<NodeEnvRpcFunctions, FakeHubLocal>(
        {
          async register(input) {
            registrations.push(input);
            const res = await options.local.register(input);
            if (res.ok !== true) setTimeout(() => { if (ws.readyState === WebSocket.OPEN) ws.close(4003, 'register rejected'); }, 10).unref();
            return res;
          },
          heartbeat(nodeId, input) { heartbeats.push({ nodeId, input }); return options.local.heartbeat(nodeId, input); },
          onEnvExecOutput(event) { options.local.onEnvExecOutput(event); },
        },
        {
          post: (data) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data)); },
          on: (dispatch) => {
            ws.on('message', (raw) => {
              try {
                const parsed: unknown = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw as ArrayBuffer).toString('utf8'));
                if (parsed !== null && typeof parsed === 'object') dispatch(parsed);
              } catch { /* non-JSON frames never reach birpc */ }
            });
          },
          serialize: (d) => d,
          deserialize: (d) => d as never,
          timeout: 30_000,
        },
      );
      nodeRpc = rpc;
      ws.once('close', () => { openSockets.delete(ws); rpc.$close(); });
      wss.emit('connection', ws, req);
    });
  });
  await new Promise<void>((resolve) => server.listen(options.port ?? 0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address !== null && typeof address === 'object');
  return {
    url: `http://127.0.0.1:${address.port}`,
    port: address.port,
    registrations,
    heartbeats,
    openSockets,
    nodeRpc: () => nodeRpc,
    disconnectAll() { for (const ws of openSockets) ws.close(); },
    close: async () => {
      for (const ws of openSockets) ws.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
