import http from 'node:http';
import assert from 'node:assert/strict';
import { WebSocket, WebSocketServer } from 'ws';
import { createBirpc, type BirpcReturn } from 'birpc';
import type {
  EnvExecOutputEvent,
  NodeEnvRpcFunctions,
  NodeHeartbeatInput,
  NodeRegisterInput,
  NodeRegisterResult,
} from '@helmx/protocol';

/**
 * Hub-side handlers a test supplies to the fake gateway. Same shape as `HubSideFunctions`
 * (`src/daemon/connection.ts`); birpc awaits handler results, so sync and async both work.
 */
export interface FakeHubLocal {
  register(input: NodeRegisterInput): NodeRegisterResult | Promise<NodeRegisterResult>;
  heartbeat(nodeId: string, input?: NodeHeartbeatInput): boolean | Promise<boolean>;
  onEnvExecOutput(event: EnvExecOutputEvent): void;
}

export interface FakeHub {
  url: string;
  port: number;
  /** Every `register` attempt the Hub saw, in order (rejected ones included). */
  registrations: NodeRegisterInput[];
  /** Every `heartbeat` the Hub saw; `input` carries health snapshots / `upgradeCommit` when sent. */
  heartbeats: { nodeId: string; input?: NodeHeartbeatInput }[];
  /** Node sockets currently open from the Hub's perspective. */
  openSockets: ReadonlySet<WebSocket>;
  /** Hub-side birpc client toward the most recently connected node (reverse RPC such as `envExec`). */
  nodeRpc(): BirpcReturn<NodeEnvRpcFunctions, FakeHubLocal> | undefined;
  /** Server-initiated graceful drop of every node socket; the daemon observes `close` and reconnects. */
  disconnectAll(): void;
  close(): Promise<void>;
}

/** Same grace the real gateway gives a rejected daemon before closing it with `4003`. */
const REJECT_CLOSE_DELAY_MS = 10;

/**
 * Real `http.Server` + `WebSocketServer` + birpc standing in for the Hub's node gateway (`/ws/node`).
 * Owns the transport only: upgrade routing matches `@helmx/envfabric` `ws-upgrade-route.ts` and birpc
 * framing matches its `ws-gateway.ts` (identity serialize/deserialize, JSON on the wire, `$close` on
 * socket drop, `4003` after a rejected `register`). Each test's `local` is its own register/heartbeat policy.
 */
export async function startFakeHub(options: { local: FakeHubLocal; port?: number }): Promise<FakeHub> {
  const registrations: NodeRegisterInput[] = [];
  const heartbeats: { nodeId: string; input?: NodeHeartbeatInput }[] = [];
  const openSockets = new Set<WebSocket>();
  let nodeRpc: BirpcReturn<NodeEnvRpcFunctions, FakeHubLocal> | undefined;

  const server = http.createServer((_req, res) => {
    res.writeHead(404).end();
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    // Same routing as `attachWsUpgradeRoute` (envfabric `ws-upgrade-route.ts`): parse the request URL,
    // destroy malformed ones, and match the exact pathname (query string allowed).
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      socket.destroy();
      return;
    }
    if (url.pathname !== '/ws/node') {
      // The real route leaves other paths to the sibling tunnel gateway; the fake has none, so reject explicitly.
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
            const result = await options.local.register(input);
            if (result.ok !== true) {
              setTimeout(() => {
                if (ws.readyState === WebSocket.OPEN) ws.close(4003, 'register rejected');
              }, REJECT_CLOSE_DELAY_MS).unref();
            }
            return result;
          },
          heartbeat(nodeId, input) {
            heartbeats.push({ nodeId, input });
            return options.local.heartbeat(nodeId, input);
          },
          onEnvExecOutput(event) {
            options.local.onEnvExecOutput(event);
          },
        },
        {
          post: (data) => {
            if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
          },
          on: (dispatch) => {
            ws.on('message', (raw) => {
              const text = typeof raw === 'string' ? raw : Buffer.from(raw as ArrayBuffer).toString('utf8');
              let parsed: unknown;
              try {
                parsed = JSON.parse(text);
              } catch {
                return; // Non-JSON frames never reach birpc.
              }
              if (parsed !== null && typeof parsed === 'object') dispatch(parsed);
            });
          },
          serialize: (data) => data,
          deserialize: (data) => data as never,
          timeout: 30_000,
        },
      );
      nodeRpc = rpc;
      ws.once('close', () => {
        openSockets.delete(ws);
        // Like the real gateway: a dropped node rejects its in-flight reverse RPC calls promptly.
        rpc.$close();
      });
      // `handleUpgrade` with a callback skips the `connection` event; re-emit so `wss.on('connection')`
      // listeners behave as on a real server.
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
    disconnectAll() {
      for (const ws of openSockets) ws.close();
    },
    close: async () => {
      for (const ws of openSockets) ws.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
