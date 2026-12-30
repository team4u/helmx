import assert from 'node:assert/strict';
import http from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import type { CleanupRegistrar } from '@helmx/test-kit/node';
import { createSocketBirpcEvents } from '@helmx/env-io/internal/ws';
import { createBirpc, type BirpcReturn } from 'birpc';
import { negotiateNodeProtocol } from '@helmx/protocol';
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

interface HubOptions {
  expectedToken?: string;
  reject?: boolean;
  heartbeatMs?: number;
  port?: number;
  register?: FakeHubLocal['register'];
  heartbeat?: FakeHubLocal['heartbeat'];
  extraUpgrade?: (pathname: string, req: http.IncomingMessage, socket: Duplex, head: Buffer) => boolean;
}

export type TokenHubFixture = Awaited<ReturnType<typeof openTokenHub>>;

export async function openTokenHub(t: CleanupRegistrar, options: HubOptions = {}) {
  let expectedToken = options.expectedToken ?? '';
  const register: FakeHubLocal['register'] = options.register ?? ((input) =>
    options.reject || (expectedToken !== '' && input.token !== expectedToken)
      ? { ok: false, heartbeatMs: 0, reason: 'invalid token' }
      : { ok: true, heartbeatMs: options.heartbeatMs ?? 60_000, protocol: negotiateNodeProtocol(input) });
  const execOutputs: EnvExecOutputEvent[] = [];
  const registrations: NodeRegisterInput[] = [];
  const heartbeats: { nodeId: string; input?: NodeHeartbeatInput }[] = [];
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
      const rpc = createBirpc<NodeEnvRpcFunctions, FakeHubLocal>(
        {
          async register(input): Promise<NodeRegisterResult> {
            registrations.push(input);
            const res = await register(input);
            if (res.ok && res.protocol?.upgradeVersion != null) {
              const probe = { version: res.protocol.upgradeVersion, nonce: 'fixture-upgrade' };
              assert.deepEqual(await rpc.nodeProbeUpgrade!(probe), probe);
            }
            if (res.ok !== true) setTimeout(() => { if (ws.readyState === WebSocket.OPEN) ws.close(4003, 'register rejected'); }, 10).unref();
            return res;
          },
          heartbeat(nodeId, input) { heartbeats.push({ nodeId, input }); return options.heartbeat?.(nodeId, input) ?? true; },
          onEnvExecOutput(event) { execOutputs.push(event); },
        },
        {
          post: (data) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data)); },
          ...createSocketBirpcEvents(ws, () => {}),
          serialize: (d) => d,
          deserialize: (d) => d,
          timeout: 30_000,
        },
      );
      nodeRpc = rpc;
      ws.once('close', () => rpc.$close());
      wss.emit('connection', ws, req);
    });
  });
  await new Promise<void>((resolve) => server.listen(options.port ?? 0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address !== null && typeof address === 'object');
  const close = async () => {
    for (const ws of wss.clients) ws.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  t.onTestFinished(close);
  return {
    url: `http://127.0.0.1:${address.port}`,
    port: address.port,
    registrations, heartbeats, execOutputs, close,
    openSockets: wss.clients,
    setExpectedToken(next: string) { expectedToken = next; },
    heartbeatInputs: () => heartbeats.flatMap((b) => b.input === undefined ? [] : [b.input]),
    nodeRpc: () => nodeRpc,
    disconnectAll() { for (const ws of wss.clients) ws.close(); },
  };
}
