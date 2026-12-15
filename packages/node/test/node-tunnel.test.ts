import assert from 'node:assert/strict';
import { PassThrough, type Duplex } from 'node:stream';
import { test } from 'vitest';
import { deferred, sleep as delay } from '@helmx/test-kit';
import type { CleanupRegistrar } from '@helmx/test-kit/node';
import { decodeWsRawData } from '../src/daemon/env-rpc-shared.js';
import { openNodeTunnelStream } from '../src/daemon/tunnel-client.js';
import {
  assertRpcErr,
  duplexPair,
  openEnvRpcServer,
  startTcpServer,
  startWsServer,
} from './helpers/node-cli-helpers.js';

function readUntil(stream: Duplex, needle: string, timeoutMs = 5_000): Promise<string> {
  return new Promise<string>((resolve) => {
    let buf = '';
    const timer = setTimeout(() => resolve(buf), timeoutMs);
    const onData = (chunk: Buffer) => {
      buf += chunk.toString();
      if (buf.includes(needle)) { clearTimeout(timer); stream.off('data', onData); resolve(buf); }
    };
    stream.on('data', onData);
  });
}

function makePeerOpener(delayMs = 0) {
  const peers: Duplex[] = [];
  return {
    peers,
    openTunnelStream: async () => {
      if (delayMs > 0) await delay(delayMs);
      const [nodeSide, peerSide] = duplexPair();
      peerSide.on('error', () => undefined);
      peers.push(peerSide);
      return nodeSide;
    },
  };
}

async function startBannerEchoServer(t: CleanupRegistrar | undefined, banner: string) {
  const received: Buffer[] = [];
  const srv = await startTcpServer(t, (socket) => {
    if (banner) socket.write(banner);
    socket.on('data', (chunk) => { received.push(chunk); socket.write(chunk); });
  });
  return { ...srv, received };
}

test('nodeTunnelOpen validates parameters strictly and normalizes port/host refusals to connect_failed', async (t) => {
  const { server } = openEnvRpcServer(t, { openTunnelStream: async () => new PassThrough() });
  for (const bad of [
    {}, { tunnelId: '', port: 80 }, { tunnelId: 'x'.repeat(129), port: 80 },
    { tunnelId: 't1', port: 0 }, { tunnelId: 't1', port: 65536 }, { tunnelId: 't1', port: 1.5 }, { tunnelId: 't1', port: '8080' },
    { tunnelId: 't1', port: 80, extra: 1 }, { tunnelId: 't1', port: 80, timeoutMs: -1 }, { tunnelId: 't1', port: 80, timeoutMs: 'x' },
    { tunnelId: 't1', port: 80, host: 123 }, { tunnelId: 't1', port: 80, host: '' }, { tunnelId: 't1', port: 80, host: ' 127.0.0.1' },
    { tunnelId: 't1', port: 80, host: 'bad\nhost' }, { tunnelId: 't1', port: 80, host: 'bad\u00a0host' },
    { tunnelId: 't1', port: 80, host: 'bad\thost' }, { tunnelId: 't1', port: 80, host: 'a'.repeat(256) },
    { tunnelId: 't1', socketPath: '' }, { tunnelId: 't1', socketPath: 'relative/herdr.sock' },
    { tunnelId: 't1', socketPath: '/tmp/../etc/passwd' },
    { tunnelId: 't1', socketPath: 'C:\\Users\\dev\\AppData\\Roaming\\herdr\\herdr.sock' },
    { tunnelId: 't1', socketPath: '\\\\remote-host\\pipe\\herdr' }, { tunnelId: 't1', socketPath: '\\\\.\\pipe\\' },
    { tunnelId: 't1', socketPath: '/tmp/ok.sock', port: 80 }, { tunnelId: 't1', socketPath: '/tmp/ok.sock', host: '127.0.0.1' },
  ]) assertRpcErr(await server.nodeTunnelOpen(bad as never), 'invalid', undefined, JSON.stringify(bad));
  assert.equal(server.getActiveTunnelCount(), 0);

  const probe = await startBannerEchoServer(undefined, 'x');
  const deadPort = probe.port;
  await probe.close();
  assertRpcErr(await server.nodeTunnelOpen({ tunnelId: 't-refused', port: deadPort }), 'connect_failed', /ECONNREFUSED/);
  assertRpcErr(await server.nodeTunnelOpen({ tunnelId: 't-refused-host', host: 'localhost', port: deadPort }), 'connect_failed', new RegExp(`localhost:${deadPort}`));
  assert.equal(server.getActiveTunnelCount(), 0);
});

test('nodeTunnelOpen preserves initial banner, supports explicit host, transfers 4MiB, and flushes 2MiB on end', async (t) => {
  const banner = 'HELLO-BANNER\r\n';
  const srv = await startBannerEchoServer(t, banner);
  const opener1 = makePeerOpener(150);
  const { server } = openEnvRpcServer(t, { openTunnelStream: opener1.openTunnelStream });
  assert.equal((await server.nodeTunnelOpen({ tunnelId: 't-banner', port: srv.port })).ok, true);
  const peer = opener1.peers[0]!;
  assert.ok((await readUntil(peer, banner)).includes(banner));
  peer.write('ping-through-tunnel');
  assert.ok((await readUntil(peer, 'ping-through-tunnel')).includes('ping-through-tunnel'));
  assert.ok(srv.received.some((c) => c.toString().includes('ping-through-tunnel')));
  peer.destroy();

  const srvHost = await startBannerEchoServer(t, 'HOST-BANNER\r\n');
  const opener2 = makePeerOpener();
  const { server: sHost } = openEnvRpcServer(t, { openTunnelStream: opener2.openTunnelStream });
  assert.equal((await sHost.nodeTunnelOpen({ tunnelId: 't-host', host: 'localhost', port: srvHost.port })).ok, true);
  assert.ok((await readUntil(opener2.peers[0]!, 'HOST-BANNER')).includes('HOST-BANNER'));
  opener2.peers[0]!.destroy();
  assert.equal((await sHost.nodeTunnelOpen({ tunnelId: 't-default', port: srvHost.port })).ok, true);
  opener2.peers[1]!.destroy();

  const srvBig = await startBannerEchoServer(t, '');
  const opener3 = makePeerOpener();
  const { server: sBig } = openEnvRpcServer(t, { openTunnelStream: opener3.openTunnelStream });
  assert.equal((await sBig.nodeTunnelOpen({ tunnelId: 't-big', port: srvBig.port })).ok, true);
  const bigPeer = opener3.peers[0]!;
  const payload = 'A'.repeat(4 * 1024 * 1024);
  const chunks: Buffer[] = [];
  let total = 0;
  const echoedBig = new Promise<string>((resolve) => {
    const timer = setTimeout(() => resolve('TIMEOUT'), 10_000);
    bigPeer.on('data', (c: Buffer) => {
      chunks.push(c);
      total += c.length;
      if (total >= payload.length) { clearTimeout(timer); resolve(Buffer.concat(chunks).toString()); }
    });
  });
  bigPeer.write(payload);
  assert.equal(await echoedBig, payload);
  bigPeer.destroy();

  const response = 'R'.repeat(2 * 1024 * 1024);
  const endSrv = await startTcpServer(t, (socket) => {
    socket.on('data', (c) => { if (c.toString().includes('req')) socket.end(response); });
  });
  const opener4 = makePeerOpener();
  const { server: sEnd } = openEnvRpcServer(t, { openTunnelStream: opener4.openTunnelStream });
  assert.equal((await sEnd.nodeTunnelOpen({ tunnelId: 't-flush', port: endSrv.port })).ok, true);
  const endPeer = opener4.peers[0]!;
  const endChunks: Buffer[] = [];
  const got = new Promise<string>((resolve) => {
    const timer = setTimeout(() => resolve('TIMEOUT'), 10_000);
    const done = () => { clearTimeout(timer); resolve(Buffer.concat(endChunks).toString()); };
    endPeer.on('data', (c: Buffer) => endChunks.push(c));
    endPeer.once('end', done);
    endPeer.once('close', done);
  });
  endPeer.end('req');
  assert.equal(await got, response);
});

test('nodeTunnelOpen handshake interruption: dispose, abort, and peer disconnect settle immediately without leaks', async (t) => {
  const conn1 = deferred<void>();
  const srv1 = await startTcpServer(t, () => conn1.resolve());
  let resolveStream: ((s: Duplex) => void) | undefined;
  const { server: s1 } = openEnvRpcServer(t, {
    openTunnelStream: (_id, signal) => new Promise<Duplex>((res, rej) => {
      resolveStream = res;
      signal?.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { code: 'aborted' })), { once: true });
    }),
  });
  const open1 = s1.nodeTunnelOpen({ tunnelId: 't-dispose', port: srv1.port, timeoutMs: 15_000 });
  await conn1.promise;
  assert.equal(s1.getActiveTunnelCount(), 1);
  const t0 = Date.now();
  await s1.dispose();
  assert.ok(Date.now() - t0 < 5_000);
  assertRpcErr(await open1, 'aborted');
  assert.equal(s1.getActiveTunnelCount(), 0);
  resolveStream?.(new PassThrough());
  await delay(50);
  assert.equal(s1.getActiveTunnelCount(), 0);

  const streamOpened = deferred<void>();
  const srv2 = await startTcpServer(t, () => undefined);
  const signals: AbortSignal[] = [];
  const { server: s2 } = openEnvRpcServer(t, {
    openTunnelStream: (_id, signal) => new Promise<Duplex>(() => { signals.push(signal!); streamOpened.resolve(); }),
  });
  const open2 = s2.nodeTunnelOpen({ tunnelId: 't-abort', port: srv2.port, timeoutMs: 15_000 });
  await streamOpened.promise;
  assert.equal(s2.getActiveTunnelCount(), 1);
  const t1 = Date.now();
  await s2.nodeTunnelAbort('t-abort');
  assertRpcErr(await open2, 'aborted');
  assert.ok(Date.now() - t1 < 5_000);
  assert.deepEqual([s2.getActiveTunnelCount(), signals[0]?.aborted], [0, true]);
  await s2.nodeTunnelAbort('no-such');

  const srv3 = await startBannerEchoServer(t, '');
  const { server: s3 } = openEnvRpcServer(t, { openTunnelStream: () => new Promise<Duplex>(() => undefined) });
  const open3 = s3.nodeTunnelOpen({ tunnelId: 't-early', port: srv3.port, timeoutMs: 15_000 });
  await delay(100);
  const t2 = Date.now();
  for (const sock of srv3.sockets) sock.destroy();
  const r3 = await open3;
  assert.ok(Date.now() - t2 < 2_000);
  assert.equal(r3.ok, false);
  if (!r3.ok) assert.ok(['connect_failed', 'aborted'].includes(r3.error.code));
  assert.equal(s3.getActiveTunnelCount(), 0);
});

test('nodeTunnelOpen draining rejects/resumes admission and dispose destroys all active streams', async (t) => {
  const srv = await startBannerEchoServer(t, '');
  const streams: PassThrough[] = [];
  const { server } = openEnvRpcServer(t, {
    openTunnelStream: async () => { const s = new PassThrough(); streams.push(s); return s; },
  });
  const [a, b] = await Promise.all([
    server.nodeTunnelOpen({ tunnelId: 't-a', port: srv.port }),
    server.nodeTunnelOpen({ tunnelId: 't-b', port: srv.port }),
  ]);
  assert.equal(a.ok && b.ok, true);
  assert.equal(server.getActiveTunnelCount(), 2);

  server.setDraining(true);
  assertRpcErr(await server.nodeTunnelOpen({ tunnelId: 't-c', port: srv.port }), 'node_draining', /draining/);
  assert.equal(server.getActiveTunnelCount(), 2);

  server.setDraining(false);
  assert.equal((await server.nodeTunnelOpen({ tunnelId: 't-resumed', port: srv.port })).ok, true);
  assert.equal(server.getActiveTunnelCount(), 3);

  await server.dispose();
  assert.equal(server.getActiveTunnelCount(), 0);
  for (const s of streams) assert.equal(s.destroyed, true);
  assertRpcErr(await server.nodeTunnelOpen({ tunnelId: 't-d', port: srv.port }), 'aborted');
});

test('openNodeTunnelStream: decodeWsRawData, pre-aborted signal, retired generation, and ok handoff', async (t) => {
  assert.equal(decodeWsRawData([Buffer.from('{"type":'), Buffer.from('"ok"}')]), '{"type":"ok"}');
  assert.equal(decodeWsRawData(new TextEncoder().encode('{"type":"ok"}').buffer), '{"type":"ok"}');
  assert.throws(() => decodeWsRawData([Buffer.alloc(10), Buffer.alloc(10)], 15), (e: unknown) => (e as { code?: string }).code === 'invalid');

  let wsConnections = 0, active = true, retireOnOk = true;
  const { wsUrl } = await startWsServer(t, (ws) => {
    wsConnections += 1;
    ws.once('message', () => {
      if (retireOnOk) setTimeout(() => { active = false; ws.send(JSON.stringify({ type: 'ok' })); }, 30);
      else ws.send(JSON.stringify({ type: 'ok' }));
    });
  });

  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    openNodeTunnelStream({ tunnelWsUrl: wsUrl, nodeId: 'n1', token: 'n1:sec', tunnelId: 't-preabort', isGenerationActive: () => true, signal: preAborted.signal }),
    (e: unknown) => (e as { code?: string }).code === 'aborted',
  );
  assert.equal(wsConnections, 0);

  await assert.rejects(
    openNodeTunnelStream({ tunnelWsUrl: wsUrl, nodeId: 'n1', token: 'n1:sec', tunnelId: 't-retired', isGenerationActive: () => active }),
    (e: unknown) => (e as { code?: string }).code === 'aborted',
  );

  retireOnOk = false;
  const duplex = await openNodeTunnelStream({ tunnelWsUrl: wsUrl, nodeId: 'n1', token: 'n1:sec', tunnelId: 't-ok', isGenerationActive: () => true });
  duplex.on('error', () => undefined);
  duplex.destroy();
});
