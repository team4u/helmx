import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PassThrough, type Duplex } from 'node:stream';
import { test } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { NODE_PIPE_FRAME } from '@helmx/protocol';
import { waitFor } from '@helmx/test-kit';
import { useTempDir } from '@helmx/test-kit/node';
import { createDaemonConnectionManager, type HubSideFunctions } from '../src/daemon/connection.js';
import { decodeWsRawData } from '../src/daemon/env-rpc-shared.js';
import { NodePipeFrameDecoder, encodeNodePipeFrame, openNodePipeStream } from '../src/daemon/pipe-client.js';
import {
  assertRpcErr,
  duplexPair,
  openEnvRpcServer,
  openTokenHub,
  realIsAlive,
  saveEnv,
  startWsServer,
} from './helpers/node-cli-helpers.js';

test('nodePipeOpen validates parameters strictly and never spawns child on handshake failure', async (t) => {
  const { dir, server } = openEnvRpcServer(t, 'helmx-node-pipe-val-', { openPipeStream: async () => new PassThrough() });
  for (const bad of [
    {}, { pipeId: '', command: 'echo', cwd: dir }, { pipeId: 'x'.repeat(129), command: 'echo', cwd: dir },
    { pipeId: 'p1', command: '', cwd: dir }, { pipeId: 'p1', command: 'echo\u0000bad', cwd: dir },
    { pipeId: 'p1', command: 'echo', cwd: '' }, { pipeId: 'p1', command: 'echo', cwd: dir, args: ['ok', 42] },
    { pipeId: 'p1', command: 'echo', cwd: dir, args: ['a\u0000b'] }, { pipeId: 'p1', command: 'echo', cwd: dir, env: { 'A=B': '1' } },
    { pipeId: 'p1', command: 'echo', cwd: dir, env: { K: 'v\u0000' } }, { pipeId: 'p1', command: 'echo', cwd: dir, unsetEnv: 'TMUX' },
    { pipeId: 'p1', command: 'echo', cwd: dir, unsetEnv: ['TMUX', 'A=B'] }, { pipeId: 'p1', command: 'echo', cwd: dir, unsetEnv: ['*'] },
    { pipeId: 'p1', command: 'echo', cwd: dir, unsetEnv: [42] },
    { pipeId: 'p1', command: 'echo', cwd: dir, unsetEnv: Array.from({ length: 65 }, (_, i) => `K${i}`) },
    { pipeId: 'p1', command: 'echo', cwd: dir, detached: 'yes' }, { pipeId: 'p1', command: 'echo', cwd: dir, detachable: 1 },
    { pipeId: 'p1', command: 'echo', cwd: dir, timeoutMs: -5 }, { pipeId: 'p1', command: 'echo', cwd: dir, extra: true },
  ]) assertRpcErr(await server.nodePipeOpen(bad as never), 'invalid', undefined, JSON.stringify(bad));
  assert.deepEqual([server.getActivePipeCount(), server.getBlockingPipeCount()], [0, 0]);

  const { dir: dir2, server: srv2 } = openEnvRpcServer(t, 'helmx-node-pipe-no-orphan-', {
    openPipeStream: async () => { throw Object.assign(new Error('pipe handshake rejected: epoch mismatch'), { code: 'permission_denied' }); },
  });
  const sentinel = path.join(dir2, 'should-not-exist.txt');
  assertRpcErr(
    await srv2.nodePipeOpen({ pipeId: 'p-reject', command: process.execPath, args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(sentinel)}, 'spawned')`], cwd: dir2 }),
    'permission_denied',
  );
  await assert.rejects(fs.access(sentinel));
  assert.equal(srv2.getActivePipeCount(), 0);
});

test('nodePipeOpen applies unsetEnv to inherited baseline before shellEnv and input.env overlays', async (t) => {
  const hostKey = 'HELMX_TEST_NODE_UNSET_HOST';
  const globKey = 'HELMX_TEST_NODE_UNSET_GLOB_Y';
  const overlayKey = 'HELMX_TEST_NODE_UNSET_OVERLAY';
  const shellEnvKey = 'HELMX_TEST_NODE_UNSET_SHELLENV';
  saveEnv(t, { [hostKey]: 'inherited-host', [globKey]: 'inherited-glob', [overlayKey]: 'inherited-overlay', [shellEnvKey]: 'inherited-shellenv' });
  const [nodeSide, hubSide] = duplexPair();
  hubSide.on('error', () => undefined);
  const { dir, server } = openEnvRpcServer(t, 'helmx-node-pipe-unsetenv-', {
    shellEnv: { [shellEnvKey]: 'daemon-shellenv', HELMX_HUB_URL: 'http://hub.test' },
    openPipeStream: async () => nodeSide,
  });

  const script = `process.stdin.resume();process.stdin.on("end",()=>{const p=k=>process.env[k]??null;process.stdout.write(JSON.stringify({host:p(${JSON.stringify(hostKey)}),glob:p(${JSON.stringify(globKey)}),overlay:p(${JSON.stringify(overlayKey)}),shellEnv:p(${JSON.stringify(shellEnvKey)}),hub:p("HELMX_HUB_URL")}));process.exit(0);});`;
  const res = await server.nodePipeOpen({
    pipeId: 'p-unsetenv', command: process.execPath, args: ['-e', script], cwd: dir,
    env: { [overlayKey]: 'explicit-input' },
    unsetEnv: [hostKey, 'HELMX_TEST_NODE_UNSET_GLOB_*', overlayKey, shellEnvKey],
  });
  assert.equal(res.ok, true);

  const decoder = new NodePipeFrameDecoder();
  const stdout: Buffer[] = [];
  const exited = new Promise<void>((resolve) => {
    hubSide.on('data', (chunk: Buffer) => {
      for (const f of decoder.push(chunk)) {
        if (f.type === NODE_PIPE_FRAME.STDOUT) stdout.push(f.payload);
        if (f.type === NODE_PIPE_FRAME.EXIT) resolve();
      }
    });
  });
  hubSide.write(encodeNodePipeFrame(NODE_PIPE_FRAME.STDIN_EOF));
  await exited;
  assert.deepEqual(JSON.parse(Buffer.concat(stdout).toString('utf8')), {
    host: null, glob: null, overlay: 'explicit-input', shellEnv: 'daemon-shellenv', hub: 'http://hub.test',
  });
});

test('openNodePipeStream hello handshake: ok, error frame, and retired generation', async (t) => {
  let mode: 'ok' | 'reject' = 'ok';
  let seenHello: unknown;
  const { wsUrl } = await startWsServer(t, (ws) => {
    ws.once('message', (raw) => {
      seenHello = JSON.parse(decodeWsRawData(raw));
      if (mode === 'ok') ws.send(JSON.stringify({ type: 'ok' }));
      else { ws.send(JSON.stringify({ type: 'error', code: 'permission_denied', message: 'bad epoch' })); ws.close(4004); }
    });
  });

  const stream = await openNodePipeStream({ pipeWsUrl: wsUrl, nodeId: 'n1', token: 'n1:tok', pipeId: 'pipe-1', isGenerationActive: () => true });
  assert.deepEqual(seenHello, { pipeId: 'pipe-1', nodeId: 'n1', token: 'n1:tok' });
  stream.destroy();

  mode = 'reject';
  await assert.rejects(
    openNodePipeStream({ pipeWsUrl: wsUrl, nodeId: 'n1', token: 'n1:tok', pipeId: 'pipe-2', isGenerationActive: () => true }),
    (e: unknown) => (e as { code?: string })?.code === 'permission_denied',
  );
  mode = 'ok';
  await assert.rejects(
    openNodePipeStream({ pipeWsUrl: wsUrl, nodeId: 'n1', token: 'n1:tok', pipeId: 'pipe-3', isGenerationActive: () => false }),
    (e: unknown) => (e as { code?: string })?.code === 'aborted',
  );
});

test('draining tears down detachable pipes, excludes them from blocking count, keeps blocking pipes alive, and recovers', async (t) => {
  const hubSides = new Map<string, Duplex>();
  const { dir, server } = openEnvRpcServer(t, 'helmx-node-pipe-drain-', {
    detachablePipeGraceMs: 250,
    openPipeStream: async (pipeId) => { const [n, h] = duplexPair(); h.on('error', () => undefined); hubSides.set(pipeId, h); return n; },
  });

  assert.equal((await server.nodePipeOpen({ pipeId: 'p-detachable', command: process.execPath, args: ['-e', 'process.stdout.write("det-ready"); setInterval(()=>{},1000)'], cwd: dir, detachable: true })).ok, true);
  assert.deepEqual([server.getActivePipeCount(), server.getBlockingPipeCount()], [1, 0]);

  assert.equal((await server.nodePipeOpen({ pipeId: 'p-blocking', command: process.execPath, args: ['-e', 'process.stdout.write("blk-ready"); process.stdin.on("data",d=>process.stdout.write(d)); process.stdin.on("end",()=>process.exit(0));'], cwd: dir, detachable: false })).ok, true);
  assert.deepEqual([server.getActivePipeCount(), server.getBlockingPipeCount()], [2, 1]);

  const detHub = hubSides.get('p-detachable')!, blkHub = hubSides.get('p-blocking')!;
  const detClosed = new Promise<void>((resolve) => detHub.once('end', resolve));
  detHub.resume();

  server.setDraining(true);
  assertRpcErr(await server.nodePipeOpen({ pipeId: 'p-new', command: process.execPath, args: ['-e', 'process.exit(0)'], cwd: dir }), 'node_draining');
  await detClosed;
  await waitFor(() => server.getActivePipeCount() === 1, { timeoutMs: 5_000 });
  assert.equal(server.getBlockingPipeCount(), 1);

  const blkDecoder = new NodePipeFrameDecoder();
  const blkStdout: Buffer[] = [];
  let blkExit: { exitCode: number | null; signal: string | null } | undefined;
  const blkEnded = new Promise<void>((resolve) => blkHub.once('end', resolve));
  blkHub.on('data', (chunk: Buffer) => {
    for (const f of blkDecoder.push(chunk)) {
      if (f.type === NODE_PIPE_FRAME.STDOUT) blkStdout.push(f.payload);
      if (f.type === NODE_PIPE_FRAME.EXIT) blkExit = JSON.parse(f.payload.toString('utf8')) as { exitCode: number | null; signal: string | null };
    }
  });
  blkHub.write(encodeNodePipeFrame(NODE_PIPE_FRAME.STDIN, Buffer.from('ping-in-drain')));
  blkHub.write(encodeNodePipeFrame(NODE_PIPE_FRAME.STDIN_EOF));
  await blkEnded;
  assert.deepEqual(blkExit, { exitCode: 0, signal: null });
  assert.ok(Buffer.concat(blkStdout).toString('utf8').includes('ping-in-drain'));
  await waitFor(() => server.getBlockingPipeCount() === 0 && server.getActivePipeCount() === 0, { timeoutMs: 5_000 });

  server.setDraining(false);
  assert.equal((await server.nodePipeOpen({ pipeId: 'p-after-drain', command: process.execPath, args: ['-e', 'process.exit(0)'], cwd: dir, detachable: true })).ok, true);
  await waitFor(() => server.getActivePipeCount() === 0, { timeoutMs: 5_000 });
});

test('DaemonConnectionManager advertises capabilities, separates detachable/blocking workload counts, and handles drain/abort', async (t) => {
  const dir = useTempDir(t, 'helmx-node-conn-pipe-');
  const pipeWss = new WebSocketServer({ noServer: true });
  let pipeSocketsOpen = 0;
  pipeWss.on('connection', (ws) => {
    pipeSocketsOpen += 1;
    ws.once('close', () => { pipeSocketsOpen -= 1; });
    ws.once('message', () => ws.send(JSON.stringify({ type: 'ok' })));
  });
  t.onTestFinished(async () => {
    for (const s of pipeWss.clients) s.terminate();
    await new Promise<void>((resolve) => pipeWss.close(() => resolve()));
  });

  const hub = await openTokenHub(t, {
    expectedToken: 'conn-pipe-node:secret',
    heartbeatMs: 15_000,
    extraUpgrade: (pathname, req, socket, head) => {
      if (pathname !== '/ws/node-pipe') return false;
      pipeWss.handleUpgrade(req, socket, head, (ws) => pipeWss.emit('connection', ws, req));
      return true;
    },
  });

  const conn = createDaemonConnectionManager({
    hub: new URL(hub.url), hubUrl: hub.url,
    identity: { nodeId: 'conn-pipe-node', token: 'conn-pipe-node:secret' },
    dataDir: dir, installMode: 'source', envServer: { detachablePipeGraceMs: 250 },
    reconnectBaseDelayMs: 50, reconnectMaxDelayMs: 200, initialDraining: false, log: () => undefined,
    onCheckUpgrade: async () => ({ ok: false, error: { code: 'not_supported', message: 'unused' } }),
    onUpgrade: async () => ({ ok: false, error: { code: 'not_supported', message: 'unused' } }),
    isReconnectSuspended: () => false, getUpgradeCommit: () => undefined,
  });
  t.onTestFinished(() => conn.close());

  conn.connect();
  assert.equal(await conn.waitUntilRegistered(10_000), true);
  assert.deepEqual(hub.registrations[0]?.capabilities, { upgrades: true, pipeProcess: true, envScanTree: true, envWatch: true });

  type DaemonRegisterArg = Parameters<HubSideFunctions['register']>[0];
  const _valid: DaemonRegisterArg = { nodeId: 'n', token: 'n:s', hostname: 'h', platform: 'linux', capabilities: { upgrades: true, pipeProcess: true, envScanTree: true, envWatch: true } };
  assert.equal(_valid.capabilities.envWatch, true);
  // @ts-expect-error omitting capabilities.envScanTree must fail compilation on daemon registration
  const _missingEnvScanTree: DaemonRegisterArg = { nodeId: 'n', token: 'n:s', hostname: 'h', platform: 'linux', capabilities: { upgrades: true, pipeProcess: true, envWatch: true } };
  // @ts-expect-error daemon registrations must declare envWatch
  const _missingWatch: DaemonRegisterArg = { ..._valid, capabilities: { upgrades: true, pipeProcess: true, envScanTree: true } };
  void _missingWatch;
  // @ts-expect-error omitting capabilities altogether must fail compilation on daemon registration
  const _missingCapabilities: DaemonRegisterArg = { nodeId: 'n', token: 'n:s', hostname: 'h', platform: 'linux' };
  void _missingEnvScanTree;
  void _missingCapabilities;

  const rpc = hub.nodeRpc()!;
  assert.equal((await rpc.nodePipeOpen!({ pipeId: 'conn-det-1', command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], cwd: dir, detachable: true })).ok, true);
  assert.deepEqual([conn.getActiveWorkloadCount(), pipeSocketsOpen], [0, 1]);

  assert.equal((await rpc.nodePipeOpen!({ pipeId: 'conn-blk-1', command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], cwd: dir, detachable: false })).ok, true);
  assert.deepEqual([conn.getActiveWorkloadCount(), pipeSocketsOpen], [1, 2]);

  conn.applyDraining(true);
  await waitFor(() => pipeSocketsOpen === 1, { timeoutMs: 5_000 });
  assert.equal(conn.getActiveWorkloadCount(), 1);

  await rpc.nodePipeAbort!('conn-blk-1');
  await waitFor(() => conn.getActiveWorkloadCount() === 0 && pipeSocketsOpen === 0, { timeoutMs: 5_000 });
});

test('bridgeChildProcessToPipeStream terminates child and cleans activePipes on clean WS EOF', async (t) => {
  let serverWs: WebSocket | undefined;
  const { wsUrl } = await startWsServer(t, (ws) => {
    ws.once('message', () => { serverWs = ws; ws.send(JSON.stringify({ type: 'ok' })); });
  });
  const { dir, server } = openEnvRpcServer(t, 'helmx-node-pipe-eof-', {
    openPipeStream: (pipeId, signal) => openNodePipeStream({ pipeWsUrl: wsUrl, nodeId: 'n1', token: 'n1:sec', pipeId, signal, isGenerationActive: () => true }),
  });

  const pidFile = path.join(dir, 'child.pid');
  assert.equal((await server.nodePipeOpen({
    pipeId: 'eof-orphan-check', command: process.execPath,
    args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(()=>{},1000);`],
    cwd: dir,
  })).ok, true);

  let spawnedPid = 0;
  await waitFor(async () => {
    const n = Number((await fs.readFile(pidFile, 'utf8').catch(() => '')).trim());
    if (Number.isInteger(n) && n > 0) { spawnedPid = n; return true; }
    return false;
  }, { timeoutMs: 5_000 });
  assert.ok(serverWs !== undefined && server.getActivePipeCount() === 1);

  serverWs.close(1000, 'proxy idle timeout');
  await waitFor(() => server.getActivePipeCount() === 0, { timeoutMs: 5_000 });
  await waitFor(() => !realIsAlive(spawnedPid), { timeoutMs: 5_000 });
});
