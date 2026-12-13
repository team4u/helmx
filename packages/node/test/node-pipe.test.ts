/**
 * Node-side bidirectional pipe process tests (`nodePipeOpen`, `nodePipeAbort`, `openNodePipeStream`,
 * `PipeHandler` drain/detachable workload accounting):
 * - Strict parameter validation (unknown fields, invalid pipeId/command/args/cwd/env/flags/timeoutMs);
 * - Spawn-only-after-`{ type: 'ok' }` invariant: rejected `/ws/node-pipe` handshake never spawns a child;
 * - `openNodePipeStream` client handshake against real WebSocketServer (`ok`, error control frame, retired gen);
 * - `setDraining(true)` rejects new `nodePipeOpen` with `node_draining`, immediately tears down
 *   `detachable: true` pipes (SIGTERM to direct child + stream destroy) while preserving detached
 *   background processes and keeping existing blocking pipes alive;
 * - `getBlockingPipeCount()` / `getActiveWorkloadCount()` excludes `detachable: true` pipes so node
 *   upgrades drain cleanly; `setDraining(false)` restores admission.
 */
import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Duplex, PassThrough, type Duplex as DuplexType } from 'node:stream';
import http from 'node:http';
import { createBirpc } from 'birpc';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import { NODE_PIPE_FRAME, type NodeEnvRpcFunctions, type NodeRegisterInput } from '@helmx/protocol';
import { waitFor } from '@helmx/test-kit';
import { cleanupDir, makeTempDir } from '@helmx/test-kit/node';
import { createDaemonConnectionManager, type HubSideFunctions } from '../src/daemon/connection.js';
import { createNodeEnvRpcServer } from '../src/daemon/env-rpc-server.js';
import { decodeWsRawData } from '../src/daemon/env-rpc-shared.js';
import {
  NodePipeFrameDecoder,
  encodeNodePipeFrame,
  openNodePipeStream,
} from '../src/daemon/pipe-client.js';

function duplexPair(): [DuplexType, DuplexType] {
  const toNode = new PassThrough();
  const toHub = new PassThrough();
  return [
    Duplex.from({ readable: toNode, writable: toHub }),
    Duplex.from({ readable: toHub, writable: toNode }),
  ];
}

test('nodePipeOpen validates parameters strictly', async () => {
  const dir = await makeTempDir('helmx-node-pipe-val-');
  const server = createNodeEnvRpcServer({
    defaultCwd: dir,
    openPipeStream: async () => new PassThrough(),
  });
  try {
    for (const bad of [
      {},
      { pipeId: '', command: 'echo', cwd: dir },
      { pipeId: 'x'.repeat(129), command: 'echo', cwd: dir },
      { pipeId: 'p1', command: '', cwd: dir },
      { pipeId: 'p1', command: 'echo\u0000bad', cwd: dir },
      { pipeId: 'p1', command: 'echo', cwd: '' },
      { pipeId: 'p1', command: 'echo', cwd: dir, args: ['ok', 42] },
      { pipeId: 'p1', command: 'echo', cwd: dir, args: ['a\u0000b'] },
      { pipeId: 'p1', command: 'echo', cwd: dir, env: { 'A=B': '1' } },
      { pipeId: 'p1', command: 'echo', cwd: dir, env: { K: 'v\u0000' } },
      { pipeId: 'p1', command: 'echo', cwd: dir, detached: 'yes' },
      { pipeId: 'p1', command: 'echo', cwd: dir, detachable: 1 },
      { pipeId: 'p1', command: 'echo', cwd: dir, timeoutMs: -5 },
      { pipeId: 'p1', command: 'echo', cwd: dir, extra: true },
    ]) {
      const res = await server.nodePipeOpen(bad as never);
      assert.equal(res.ok, false, `should reject ${JSON.stringify(bad)}`);
      assert.equal(!res.ok && res.error.code, 'invalid', `should return invalid for ${JSON.stringify(bad)}`);
    }
    assert.equal(server.getActivePipeCount(), 0);
    assert.equal(server.getBlockingPipeCount(), 0);
  } finally {
    await server.dispose();
    await cleanupDir(dir);
  }
});

test('nodePipeOpen NEVER spawns child process if /ws/node-pipe handshake fails (no orphan processes)', async () => {
  const dir = await makeTempDir('helmx-node-pipe-no-orphan-');
  const sentinelFile = path.join(dir, 'should-not-exist.txt');
  const server = createNodeEnvRpcServer({
    defaultCwd: dir,
    openPipeStream: async () => {
      throw Object.assign(new Error('pipe handshake rejected: epoch mismatch'), { code: 'permission_denied' });
    },
  });
  try {
    const res = await server.nodePipeOpen({
      pipeId: 'p-reject',
      command: process.execPath,
      args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(sentinelFile)}, 'spawned')`],
      cwd: dir,
    });
    assert.equal(res.ok, false);
    assert.equal(!res.ok && res.error.code, 'permission_denied');
    await assert.rejects(fs.access(sentinelFile), 'child process must NOT have spawned when handshake failed');
    assert.equal(server.getActivePipeCount(), 0);
  } finally {
    await server.dispose();
    await cleanupDir(dir);
  }
});

test('openNodePipeStream performs hello handshake and respects ok vs error frames and generation check', async () => {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((resolve) => wss.once('listening', resolve));
  const address = wss.address();
  assert(address !== null && typeof address === 'object');
  const wsUrl = `ws://127.0.0.1:${address.port}`;

  let mode: 'ok' | 'reject' = 'ok';
  let seenHello: unknown;
  wss.on('connection', (ws) => {
    ws.once('message', (raw) => {
      seenHello = JSON.parse(decodeWsRawData(raw));
      if (mode === 'ok') {
        ws.send(JSON.stringify({ type: 'ok' }));
      } else {
        ws.send(JSON.stringify({ type: 'error', code: 'permission_denied', message: 'bad epoch' }));
        ws.close(4004);
      }
    });
  });

  try {
    // 1. Success path
    const stream = await openNodePipeStream({
      pipeWsUrl: wsUrl,
      nodeId: 'n1',
      token: 'n1:tok',
      pipeId: 'pipe-1',
      isGenerationActive: () => true,
    });
    assert.deepEqual(seenHello, { pipeId: 'pipe-1', nodeId: 'n1', token: 'n1:tok' });
    stream.destroy();

    // 2. Rejected by gateway
    mode = 'reject';
    await assert.rejects(
      openNodePipeStream({
        pipeWsUrl: wsUrl,
        nodeId: 'n1',
        token: 'n1:tok',
        pipeId: 'pipe-2',
        isGenerationActive: () => true,
      }),
      (err: unknown) => (err as { code?: string })?.code === 'permission_denied',
    );

    // 3. Retired generation rejects immediately without dialing
    mode = 'ok';
    await assert.rejects(
      openNodePipeStream({
        pipeWsUrl: wsUrl,
        nodeId: 'n1',
        token: 'n1:tok',
        pipeId: 'pipe-3',
        isGenerationActive: () => false,
      }),
      (err: unknown) => (err as { code?: string })?.code === 'aborted',
    );
  } finally {
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }
});

test('draining tears down detachable pipes immediately, excludes them from blocking count, keeps blocking pipes alive, and recovers on setDraining(false)', async () => {
  const dir = await makeTempDir('helmx-node-pipe-drain-');
  const hubSides = new Map<string, DuplexType>();
  const server = createNodeEnvRpcServer({
    defaultCwd: dir,
    detachablePipeGraceMs: 250,
    openPipeStream: async (pipeId) => {
      const [nodeSide, hubSide] = duplexPair();
      hubSides.set(pipeId, hubSide);
      return nodeSide;
    },
  });

  try {
    // Open 1 detachable pipe and 1 blocking pipe
    const detRes = await server.nodePipeOpen({
      pipeId: 'p-detachable',
      command: process.execPath,
      args: ['-e', 'process.stdout.write("det-ready"); setInterval(() => {}, 1000)'],
      cwd: dir,
      detachable: true,
    });
    assert.equal(detRes.ok, true);
    assert.equal(server.getActivePipeCount(), 1);
    assert.equal(server.getBlockingPipeCount(), 0, 'detachable pipe must NOT count toward blocking pipes');

    const blkRes = await server.nodePipeOpen({
      pipeId: 'p-blocking',
      command: process.execPath,
      args: [
        '-e',
        'process.stdout.write("blk-ready"); process.stdin.on("data", d => process.stdout.write(d)); process.stdin.on("end", () => process.exit(0));',
      ],
      cwd: dir,
      detachable: false,
    });
    assert.equal(blkRes.ok, true);
    assert.equal(server.getActivePipeCount(), 2);
    assert.equal(server.getBlockingPipeCount(), 1, 'blocking pipe MUST count toward blocking pipes');

    const detHub = hubSides.get('p-detachable')!;
    const blkHub = hubSides.get('p-blocking')!;
    detHub.on('error', () => undefined);
    blkHub.on('error', () => undefined);

    // Observe detachable pipe frames until exit/close
    const detDecoder = new NodePipeFrameDecoder();
    const detFrames: Array<{ type: number; payload: Buffer }> = [];
    const detClosed = new Promise<void>((resolve) => detHub.once('end', resolve));
    detHub.on('data', (chunk: Buffer) => detFrames.push(...detDecoder.push(chunk)));

    // Enter drain mode (simulating node upgrade)
    server.setDraining(true);

    // New pipe open rejected with `node_draining`
    const rejectedDuringDrain = await server.nodePipeOpen({
      pipeId: 'p-new',
      command: process.execPath,
      args: ['-e', 'process.exit(0)'],
      cwd: dir,
    });
    assert.equal(rejectedDuringDrain.ok, false);
    assert.equal(!rejectedDuringDrain.ok && rejectedDuringDrain.error.code, 'node_draining');

    // Detachable pipe is torn down promptly (receives SIGTERM -> exit/close)
    await detClosed;
    await waitFor(() => server.getActivePipeCount() === 1, { timeoutMs: 5_000 });
    assert.equal(server.getBlockingPipeCount(), 1, 'existing blocking pipe must still be alive during drain');

    // Existing blocking pipe continues working cleanly and completes on stdin_eof
    const blkDecoder = new NodePipeFrameDecoder();
    const blkStdout: Buffer[] = [];
    let blkExit: { exitCode: number | null; signal: string | null } | undefined;
    const blkEnded = new Promise<void>((resolve) => blkHub.once('end', resolve));
    blkHub.on('data', (chunk: Buffer) => {
      for (const frame of blkDecoder.push(chunk)) {
        if (frame.type === NODE_PIPE_FRAME.STDOUT) blkStdout.push(frame.payload);
        if (frame.type === NODE_PIPE_FRAME.EXIT) {
          blkExit = JSON.parse(frame.payload.toString('utf8')) as { exitCode: number | null; signal: string | null };
        }
      }
    });
    blkHub.write(encodeNodePipeFrame(NODE_PIPE_FRAME.STDIN, Buffer.from('ping-in-drain')));
    blkHub.write(encodeNodePipeFrame(NODE_PIPE_FRAME.STDIN_EOF));
    await blkEnded;
    assert.deepEqual(blkExit, { exitCode: 0, signal: null });
    assert.ok(Buffer.concat(blkStdout).toString('utf8').includes('ping-in-drain'));
    await waitFor(() => server.getBlockingPipeCount() === 0 && server.getActivePipeCount() === 0, { timeoutMs: 5_000 });

    // Drain cancelled (upgrade failed): admission resumes
    server.setDraining(false);
    const recovered = await server.nodePipeOpen({
      pipeId: 'p-after-drain',
      command: process.execPath,
      args: ['-e', 'process.exit(0)'],
      cwd: dir,
      detachable: true,
    });
    assert.equal(recovered.ok, true);
    await waitFor(() => server.getActivePipeCount() === 0, { timeoutMs: 5_000 });
  } finally {
    await server.dispose();
    await cleanupDir(dir);
  }
});

test('DaemonConnectionManager advertises capabilities.pipeProcess, excludes detachable pipes from getActiveWorkloadCount, and tears them down on applyDraining(true)', async () => {
  const dir = await makeTempDir('helmx-node-conn-pipe-');
  const httpServer = http.createServer();
  const nodeWss = new WebSocketServer({ noServer: true });
  const pipeWss = new WebSocketServer({ noServer: true });

  let seenCapabilities: NodeRegisterInput['capabilities'];
  let nodeRpc: ReturnType<typeof createBirpc<NodeEnvRpcFunctions, {
    register(input: NodeRegisterInput): Promise<{ ok: boolean; heartbeatMs: number }>;
    heartbeat(): Promise<boolean>;
    onEnvExecOutput(): void;
  }>> | undefined;
  let pipeSocketsOpen = 0;

  httpServer.on('upgrade', (req, socket, head) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (pathname === '/ws/node') {
      nodeWss.handleUpgrade(req, socket, head, (ws) => nodeWss.emit('connection', ws, req));
    } else if (pathname === '/ws/node-pipe') {
      pipeWss.handleUpgrade(req, socket, head, (ws) => pipeWss.emit('connection', ws, req));
    } else {
      socket.destroy();
    }
  });

  nodeWss.on('connection', (ws) => {
    nodeRpc = createBirpc<NodeEnvRpcFunctions, {
      register(input: NodeRegisterInput): Promise<{ ok: boolean; heartbeatMs: number }>;
      heartbeat(): Promise<boolean>;
      onEnvExecOutput(): void;
    }>(
      {
        register: async (input: NodeRegisterInput) => {
          seenCapabilities = input.capabilities;
          return { ok: true, heartbeatMs: 15_000 };
        },
        heartbeat: async () => true,
        onEnvExecOutput: () => undefined,
      },
      {
        post: (data) => ws.send(JSON.stringify(data)),
        on: (fn) => ws.on('message', (raw) => fn(JSON.parse(decodeWsRawData(raw)))),
        serialize: (d: unknown) => d,
        deserialize: (d: unknown) => d,
      },
    );
  });

  pipeWss.on('connection', (ws) => {
    pipeSocketsOpen += 1;
    ws.once('close', () => {
      pipeSocketsOpen -= 1;
    });
    ws.once('message', () => {
      ws.send(JSON.stringify({ type: 'ok' }));
    });
  });

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const port = (httpServer.address() as { port: number }).port;
  const hubUrl = `http://127.0.0.1:${port}`;

  const conn = createDaemonConnectionManager({
    hub: new URL(hubUrl),
    hubUrl,
    identity: { nodeId: 'conn-pipe-node', token: 'conn-pipe-node:secret' },
    dataDir: dir,
    installMode: 'source',
    envServer: { detachablePipeGraceMs: 250 },
    reconnectBaseDelayMs: 50,
    reconnectMaxDelayMs: 200,
    initialDraining: false,
    log: () => undefined,
    onCheckUpgrade: async () => ({ ok: false, error: { code: 'not_supported', message: 'unused' } }),
    onUpgrade: async () => ({ ok: false, error: { code: 'not_supported', message: 'unused' } }),
    isReconnectSuspended: () => false,
    getUpgradeCommit: () => undefined,
  });

  try {
    conn.connect();
    assert.equal(await conn.waitUntilRegistered(10_000), true);
    assert.deepEqual(seenCapabilities, { upgrades: true, pipeProcess: true, envScanTree: true });
    // Compile-time guard: production daemon registration (`HubSideFunctions['register']`) must require
    // `capabilities` and every capability flag including `envScanTree` (never silently omitted).
    type DaemonRegisterArg = Parameters<HubSideFunctions['register']>[0];
    const _validDaemonReg: DaemonRegisterArg = {
      nodeId: 'n',
      token: 'n:s',
      hostname: 'h',
      platform: 'linux',
      capabilities: { upgrades: true, pipeProcess: true, envScanTree: true },
    };
    assert.equal(_validDaemonReg.capabilities.envScanTree, true);
    const _missingEnvScanTree: DaemonRegisterArg = {
      nodeId: 'n',
      token: 'n:s',
      hostname: 'h',
      platform: 'linux',
      // @ts-expect-error omitting capabilities.envScanTree must fail compilation on daemon registration
      capabilities: { upgrades: true, pipeProcess: true },
    };
    // @ts-expect-error omitting capabilities altogether must fail compilation on daemon registration
    const _missingCapabilities: DaemonRegisterArg = {
      nodeId: 'n',
      token: 'n:s',
      hostname: 'h',
      platform: 'linux',
    };
    void _missingEnvScanTree;
    void _missingCapabilities;
    assert.ok(nodeRpc !== undefined);

    // Open a detachable pipe: active workload count stays 0
    const detOpen = await nodeRpc.nodePipeOpen!({
      pipeId: 'conn-det-1',
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      cwd: dir,
      detachable: true,
    });
    assert.equal(detOpen.ok, true);
    assert.equal(conn.getActiveWorkloadCount(), 0, 'detachable pipe must NOT count in getActiveWorkloadCount');
    assert.equal(pipeSocketsOpen, 1);

    // Open a blocking pipe: active workload count becomes 1
    const blkOpen = await nodeRpc.nodePipeOpen!({
      pipeId: 'conn-blk-1',
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      cwd: dir,
      detachable: false,
    });
    assert.equal(blkOpen.ok, true);
    assert.equal(conn.getActiveWorkloadCount(), 1, 'blocking pipe MUST count in getActiveWorkloadCount');
    assert.equal(pipeSocketsOpen, 2);

    // applyDraining(true) tears down detachable pipe immediately while keeping blocking pipe alive
    conn.applyDraining(true);
    await waitFor(() => pipeSocketsOpen === 1, { timeoutMs: 5_000 });
    assert.equal(conn.getActiveWorkloadCount(), 1);

    // Abort blocking pipe -> workload count drops to 0
    await nodeRpc.nodePipeAbort!('conn-blk-1');
    await waitFor(() => conn.getActiveWorkloadCount() === 0 && pipeSocketsOpen === 0, { timeoutMs: 5_000 });
  } finally {
    await conn.close();
    for (const s of nodeWss.clients) s.terminate();
    for (const s of pipeWss.clients) s.terminate();
    await new Promise<void>((resolve) => nodeWss.close(() => resolve()));
    await new Promise<void>((resolve) => pipeWss.close(() => resolve()));
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await cleanupDir(dir);
  }
});

test('bridgeChildProcessToPipeStream terminates child and cleans activePipes on clean WS EOF (end without close)', async () => {
  const dir = await makeTempDir('helmx-node-pipe-eof-');
  const wss = new WebSocketServer({ port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  const { port } = wss.address() as AddressInfo;

  let serverWs: WebSocket | undefined;
  wss.on('connection', (ws) => {
    ws.once('message', () => {
      serverWs = ws;
      ws.send(JSON.stringify({ type: 'ok' }));
    });
  });

  let spawnedPid: number | undefined;
  const server = createNodeEnvRpcServer({
    defaultCwd: dir,
    openPipeStream: (pipeId, signal) =>
      openNodePipeStream({
        pipeWsUrl: `ws://127.0.0.1:${port}`,
        nodeId: 'n1',
        token: 'n1:sec',
        pipeId,
        signal,
        isGenerationActive: () => true,
      }),
  });

  try {
    const pidFile = path.join(dir, 'child.pid');
    const res = await server.nodePipeOpen({
      pipeId: 'eof-orphan-check',
      command: process.execPath,
      args: [
        '-e',
        `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`,
      ],
      cwd: dir,
    });
    assert.equal(res.ok, true);
    await waitFor(
      async () => {
        try {
          const text = (await fs.readFile(pidFile, 'utf8')).trim();
          if (text !== '') {
            spawnedPid = Number(text);
            return Number.isInteger(spawnedPid) && spawnedPid > 0;
          }
        } catch {
          // Wait until child writes PID.
        }
        return false;
      },
      { timeoutMs: 5_000 },
    );
    assert.ok(serverWs !== undefined);
    assert.equal(server.getActivePipeCount(), 1);

    // Simulate a reverse proxy or peer closing the WS cleanly (WS Close frame -> createWebSocketStream emits `'end'` only).
    serverWs.close(1000, 'proxy idle timeout');

    // Node daemon must react to `'end'`, clean up activePipes, and terminate the child process (zero orphan leak).
    await waitFor(() => server.getActivePipeCount() === 0, { timeoutMs: 5_000 });
    await waitFor(
      () => {
        try {
          process.kill(spawnedPid!, 0);
          return false;
        } catch {
          return true;
        }
      },
      { timeoutMs: 5_000 },
    );
  } finally {
    await server.dispose();
    for (const c of wss.clients) c.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await cleanupDir(dir);
  }
});
