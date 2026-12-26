import assert from 'node:assert/strict';
import { errorMonitor } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PassThrough, type Duplex } from 'node:stream';
import { test } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { NODE_PIPE_FRAME } from '@helmx/protocol';
import { deferred, waitFor } from '@helmx/test-kit';
import { useTempDir } from '@helmx/test-kit/node';
import { createDaemonConnectionManager, type HubSideFunctions } from '../src/daemon/connection.js';
import { openNodeWsStream } from '../src/daemon/ws-stream-client.js';
import { decodeWsRawData, PipeFrameDecoder, encodePipeFrame } from '@helmx/env-io';
import {
  assertRpcErr,
  duplexPair,
  openEnvRpcServer,
  openTokenHub,
  realIsAlive,
  saveEnv,
  startWsServer,
} from './helpers/node-cli-helpers.js';

function collectPipe(stream: Duplex) {
  const decoder = new PipeFrameDecoder();
  const stdout: Buffer[] = [];
  const exit = deferred<{ exitCode: number | null; signal: string | null }>();
  stream.on('data', (chunk: Buffer) => {
    for (const frame of decoder.push(chunk)) {
      if (frame.type === NODE_PIPE_FRAME.STDOUT) stdout.push(frame.payload);
      if (frame.type === NODE_PIPE_FRAME.EXIT) exit.resolve(JSON.parse(frame.payload.toString('utf8')));
    }
  });
  return { text: () => Buffer.concat(stdout).toString('utf8'), exit: exit.promise };
}

test('nodePipeOpen validates parameters strictly and never spawns child on handshake failure', async (t) => {
  const { dir, server } = openEnvRpcServer(t, 'helmx-node-pipe-val-', { openPipeStream: async () => new PassThrough() });
  const valid = { pipeId: 'p1', command: 'echo', cwd: dir };
  const invalid = [
    { pipeId: '' }, { pipeId: 'x'.repeat(129) }, { command: '' }, { command: 'echo\u0000bad' }, { cwd: '' },
    { args: ['ok', 42] }, { args: ['a\u0000b'] }, { env: { 'A=B': '1' } }, { env: { K: 'v\u0000' } },
    { unsetEnv: 'TMUX' }, { unsetEnv: ['TMUX', 'A=B'] }, { unsetEnv: ['*'] }, { unsetEnv: [42] },
    { unsetEnv: Array.from({ length: 65 }, (_, i) => `K${i}`) },
    { detached: 'yes' }, { detachable: 1 }, { timeoutMs: -5 }, { extra: true },
  ];
  for (const bad of [{}, ...invalid.map((patch) => ({ ...valid, ...patch }))]) {
    assertRpcErr(await server.nodePipeOpen(bad as never), 'invalid', undefined, JSON.stringify(bad));
  }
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

test('a wrong-direction frame closes only its pipe and releases the id', async t => {
  const [node, hub] = duplexPair();
  hub.on('error', () => undefined);
  const failure = deferred<Error>();
  node.once(errorMonitor, error => failure.resolve(error));
  const { dir, server } = openEnvRpcServer(t, 'helmx-node-pipe-direction-', { openPipeStream: async () => node });
  const input = { pipeId: 'direction', command: process.execPath, args: ['-e', 'process.stdin.resume()'], cwd: dir };
  assert.equal((await server.nodePipeOpen(input)).ok, true);
  hub.write(encodePipeFrame(NODE_PIPE_FRAME.STDOUT, Buffer.from('unexpected')));
  const error = await failure.promise;
  assert.match(error.message, /unexpected Hub->Node pipe frame/);
  assert.equal('code' in error && error.code, 'node_pipe_protocol_error');
  assert.deepEqual([server.getActivePipeCount(), server.getBlockingPipeCount()], [0, 0]);
  assert.equal((await server.envExists({ path: dir })).ok, true);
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

  const pipe = collectPipe(hubSide);
  hubSide.write(encodePipeFrame(NODE_PIPE_FRAME.STDIN_EOF));
  await pipe.exit;
  assert.deepEqual(JSON.parse(pipe.text()), {
    host: null, glob: null, overlay: 'explicit-input', shellEnv: 'daemon-shellenv', hub: 'http://hub.test',
  });
});

test('openNodeWsStream pipe hello handshake: ok, error frame, and retired generation', async (t) => {
  let mode: 'ok' | 'reject' = 'ok';
  let seenHello: unknown;
  const { wsUrl } = await startWsServer(t, (ws) => {
    ws.once('message', (raw) => {
      seenHello = JSON.parse(decodeWsRawData(raw));
      if (mode === 'ok') ws.send(JSON.stringify({ type: 'ok' }));
      else { ws.send(JSON.stringify({ type: 'error', code: 'permission_denied', message: 'bad epoch' })); ws.close(4004); }
    });
  });

  const open = (pipeId: string, active = true) =>
    openNodeWsStream({ label: 'pipe', wsUrl, nodeId: 'n1', token: 'n1:tok', id: pipeId, isGenerationActive: () => active });
  const stream = await open('pipe-1');
  assert.deepEqual(seenHello, { pipeId: 'pipe-1', nodeId: 'n1', token: 'n1:tok' });
  stream.destroy();

  mode = 'reject';
  await assert.rejects(open('pipe-2'), { code: 'permission_denied' });
  mode = 'ok';
  await assert.rejects(open('pipe-3', false), { code: 'aborted' });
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

  const blkEnded = new Promise<void>((resolve) => blkHub.once('end', resolve));
  const blocking = collectPipe(blkHub);
  blkHub.write(encodePipeFrame(NODE_PIPE_FRAME.STDIN, Buffer.from('ping-in-drain')));
  blkHub.write(encodePipeFrame(NODE_PIPE_FRAME.STDIN_EOF));
  await blkEnded;
  assert.deepEqual(await blocking.exit, { exitCode: 0, signal: null });
  assert.ok(blocking.text().includes('ping-in-drain'));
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
    openPipeStream: (pipeId, signal) => openNodeWsStream({ label: 'pipe', wsUrl, nodeId: 'n1', token: 'n1:sec', id: pipeId, signal, isGenerationActive: () => true }),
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
