/**
 * Node-side TCP tunnel tests (`nodeTunnelOpen` / `nodeTunnelAbort`): real TCP loopback +
 * real duplex pairs built from `Duplex.from({ readable, writable })` so data genuinely
 * flows through both tunnel ends rather than bypassing it.
 * Covers: strict parameter validation (unknown fields, invalid tunnelId/port/host),
 * port connection refused -> `connect_failed`, default `127.0.0.1` vs explicit `host`
 * passthrough, immediate settle on `dispose()` during handshake, peer disconnect during
 * handshake, `abort` RPC cancelling connect, banner first-packet preservation, large
 * payloads, and `end` flushing complete responses.
 */
import { test } from 'vitest';
import assert from 'node:assert/strict';
import net from 'node:net';
import { Duplex, PassThrough, type Duplex as DuplexType } from 'node:stream';
import { WebSocketServer } from 'ws';
import { sleep as delay } from '@helmx/test-kit';
import type { CleanupRegistrar } from '@helmx/test-kit/node';
import { decodeWsRawData } from '../src/daemon/env-rpc-shared.js';
import { openNodeTunnelStream } from '../src/daemon/tunnel-client.js';
import { openEnvRpcServer } from './helpers/node-cli-helpers.js';

/** Real duplex pair: data written to `a` reads from `b` (relayed through tunnel stream). */
function duplexPair(): [DuplexType, DuplexType] {
  const toNode = new PassThrough();
  const toHub = new PassThrough();
  return [
    Duplex.from({ readable: toNode, writable: toHub }),
    Duplex.from({ readable: toHub, writable: toNode }),
  ];
}

function readUntil(stream: DuplexType, needle: string, timeoutMs = 5_000): Promise<string> {
  return new Promise<string>((resolve) => {
    let buf = '';
    const timer = setTimeout(() => resolve(buf), timeoutMs);
    const onData = (chunk: Buffer) => {
      buf += chunk.toString();
      if (buf.includes(needle)) {
        clearTimeout(timer);
        stream.off('data', onData);
        resolve(buf);
      }
    };
    stream.on('data', onData);
  });
}

function makePeerOpener(delayMs = 0) {
  const peers: DuplexType[] = [];
  const openTunnelStream = async () => {
    if (delayMs > 0) await delay(delayMs);
    const [nodeSide, peerSide] = duplexPair();
    peers.push(peerSide);
    return nodeSide;
  };
  return { peers, openTunnelStream };
}

/** Loopback TCP server: sends banner immediately on accept and echoes subsequent incoming bytes. */
async function startBannerEchoServer(t: CleanupRegistrar | undefined, banner: string): Promise<{
  port: number;
  received: Buffer[];
  sockets: net.Socket[];
  close(): Promise<void>;
}> {
  const received: Buffer[] = [];
  const sockets: net.Socket[] = [];
  const server = net.createServer((socket) => {
    sockets.push(socket);
    socket.write(banner);
    socket.on('data', (chunk) => {
      received.push(chunk);
      socket.write(chunk);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address !== null && typeof address === 'object');
  const close = () =>
    new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    });
  t?.onTestFinished(close);
  return { port: address.port, received, sockets, close };
}

test('nodeTunnelOpen validates parameters strictly (unknown fields, invalid tunnelId/port/host)', async (t) => {
  const { server } = openEnvRpcServer(t, { openTunnelStream: async () => new PassThrough() });
  for (const bad of [
    {},
    { tunnelId: '', port: 80 },
    { tunnelId: 'x'.repeat(129), port: 80 },
    { tunnelId: 't1', port: 0 },
    { tunnelId: 't1', port: 65536 },
    { tunnelId: 't1', port: 1.5 },
    { tunnelId: 't1', port: '8080' },
    { tunnelId: 't1', port: 80, extra: 1 },
    { tunnelId: 't1', port: 80, timeoutMs: -1 },
    { tunnelId: 't1', port: 80, timeoutMs: 'x' },
    { tunnelId: 't1', port: 80, host: 123 },
    { tunnelId: 't1', port: 80, host: '' },
    { tunnelId: 't1', port: 80, host: ' 127.0.0.1' },
    { tunnelId: 't1', port: 80, host: 'bad\nhost' },
    { tunnelId: 't1', port: 80, host: 'bad\u00a0host' },
    { tunnelId: 't1', port: 80, host: 'bad\thost' },
    { tunnelId: 't1', port: 80, host: 'a'.repeat(256) },
    { tunnelId: 't1', socketPath: '' },
    { tunnelId: 't1', socketPath: 'relative/herdr.sock' },
    { tunnelId: 't1', socketPath: '/tmp/../etc/passwd' },
    { tunnelId: 't1', socketPath: 'C:\\Users\\dev\\AppData\\Roaming\\herdr\\herdr.sock' },
    { tunnelId: 't1', socketPath: '\\\\remote-host\\pipe\\herdr' },
    { tunnelId: 't1', socketPath: '\\\\.\\pipe\\' },
    { tunnelId: 't1', socketPath: '/tmp/ok.sock', port: 80 },
    { tunnelId: 't1', socketPath: '/tmp/ok.sock', host: '127.0.0.1' },
  ]) {
    const result = await server.nodeTunnelOpen(bad as never);
    assert.equal(result.ok, false, `should reject ${JSON.stringify(bad)}`);
    assert.equal(!result.ok && result.error.code, 'invalid', `should return invalid for ${JSON.stringify(bad)}`);
  }
  assert.equal(server.getActiveTunnelCount(), 0, 'all invalid calls rejected with zero active tunnels');
});

test('nodeTunnelOpen normalizes port refusal to connect_failed without fabricating a tunnel', async (t) => {
  const probe = await startBannerEchoServer(undefined, 'x');
  const deadPort = probe.port;
  await probe.close();
  const { server } = openEnvRpcServer(t, { openTunnelStream: async () => new PassThrough() });
  const result = await server.nodeTunnelOpen({ tunnelId: 't-refused', port: deadPort });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error.code, 'connect_failed', 'TCP refusal normalizes to connect_failed (no raw errno leak in code)');
    assert.match(result.error.message, /ECONNREFUSED/, 'message preserves underlying system diagnostic');
  }
  assert.equal(server.getActiveTunnelCount(), 0, 'failed tunnel leaves no active state');
});

test('nodeTunnelOpen preserves initial banner sent before handshake completes (pause/pipe buffering)', async (t) => {
  const banner = 'HELLO-BANNER\r\n';
  const srv = await startBannerEchoServer(t, banner);
  const { peers, openTunnelStream } = makePeerOpener(150);
  const { server } = openEnvRpcServer(t, { openTunnelStream });
  const opened = await server.nodeTunnelOpen({ tunnelId: 't-banner', port: srv.port });
  assert.equal(opened.ok, true);
  const peer = peers[0]!;
  const gotBanner = await readUntil(peer, banner);
  assert.ok(gotBanner.includes(banner), `peer should read banner across tunnel, actual: ${JSON.stringify(gotBanner)}`);
  peer.write('ping-through-tunnel');
  const echoed = await readUntil(peer, 'ping-through-tunnel');
  assert.ok(echoed.includes('ping-through-tunnel'), 'request round-tripped through tunnel');
  assert.ok(srv.received.some((c) => c.toString().includes('ping-through-tunnel')), 'echo server actually received bytes');
  peer.on('error', () => undefined);
  peer.destroy();
});

test('nodeTunnelOpen transfers large payloads bidirectionally across the tunnel', async (t) => {
  const srv = await startBannerEchoServer(t, '');
  const { peers, openTunnelStream } = makePeerOpener();
  const { server } = openEnvRpcServer(t, { openTunnelStream });
  const opened = await server.nodeTunnelOpen({ tunnelId: 't-big', port: srv.port });
  assert.equal(opened.ok, true);
  const peer = peers[0]!;
  const payload = 'A'.repeat(4 * 1024 * 1024);
  const chunks: Buffer[] = [];
  let total = 0;
  peer.on('data', (chunk) => {
    chunks.push(chunk);
    total += chunk.length;
  });
  peer.write(payload);
  const echoed = await new Promise<string>((resolve) => {
    const timer = setTimeout(() => resolve('TIMEOUT'), 10_000);
    const check = (): void => {
      if (total >= payload.length) {
        clearTimeout(timer);
        resolve(Buffer.concat(chunks).toString());
      }
    };
    peer.on('data', check);
    check();
  });
  assert.equal(echoed.length, payload.length, 'large payload round-tripped with matching length');
  assert.equal(echoed, payload, 'large payload round-tripped with identical content');
  peer.on('error', () => undefined);
  peer.destroy();
});

test('nodeTunnelOpen flushes complete response under normal end semantics without premature destroy', async (t) => {
  const response = 'R'.repeat(2 * 1024 * 1024);
  const server = net.createServer((socket) => {
    socket.on('data', (chunk) => {
      if (chunk.toString().includes('req')) socket.end(response);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  t.onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { peers, openTunnelStream } = makePeerOpener();
  const { server: rpc } = openEnvRpcServer(t, { openTunnelStream });
  const opened = await rpc.nodeTunnelOpen({ tunnelId: 't-flush', port });
  assert.equal(opened.ok, true);
  const peer = peers[0]!;
  const chunks: Buffer[] = [];
  const got = new Promise<string>((resolve) => {
    peer.on('data', (c) => chunks.push(c));
    peer.on('end', () => resolve(Buffer.concat(chunks).toString()));
    peer.on('close', () => resolve(Buffer.concat(chunks).toString()));
  });
  peer.end('req');
  let timeoutId: NodeJS.Timeout | undefined;
  const echoed = await Promise.race([
    got,
    new Promise<string>((resolve) => {
      timeoutId = setTimeout(() => resolve('TIMEOUT'), 10_000);
    }),
  ]).finally(() => {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  });
  assert.equal(echoed, response, 'complete response flushes cleanly under end semantics instead of being cut off by destroy');
});

test('nodeTunnelOpen settles immediately on dispose during handshake without waiting for timeoutMs', async (t) => {
  const srv = await startBannerEchoServer(t, '');
  let resolveStream: ((stream: DuplexType) => void) | undefined;
  const { server } = openEnvRpcServer(t, {
    openTunnelStream: (_tunnelId, signal) =>
      new Promise<DuplexType>((resolve, reject) => {
        resolveStream = resolve;
        signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'aborted' })), { once: true });
      }),
  });
  const openPromise = server.nodeTunnelOpen({ tunnelId: 't-dispose', port: srv.port, timeoutMs: 15_000 });
  await delay(100);
  assert.equal(server.getActiveTunnelCount(), 1);
  const start = Date.now();
  await server.dispose();
  assert.ok(Date.now() - start < 5_000, 'dispose should settle immediately');
  const result = await openPromise;
  assert.equal(result.ok, false, 'in-flight open during handshake should fail on dispose');
  if (!result.ok) assert.equal(result.error.code, 'aborted');
  assert.equal(server.getActiveTunnelCount(), 0);
  resolveStream?.(new PassThrough());
  await delay(50);
  assert.equal(server.getActiveTunnelCount(), 0, 'late stream must not resurrect tunnel');
});

test('nodeTunnelAbort cancels handshake connect immediately and aborts signal without waiting for timeout', async (t) => {
  const srv = await startBannerEchoServer(t, '');
  const streamSignals: AbortSignal[] = [];
  const { server } = openEnvRpcServer(t, {
    openTunnelStream: (_tunnelId, signal) =>
      new Promise<DuplexType>(() => {
        streamSignals.push(signal!);
      }),
  });
  const openPromise = server.nodeTunnelOpen({ tunnelId: 't-abort', port: srv.port, timeoutMs: 15_000 });
  await delay(100);
  assert.equal(server.getActiveTunnelCount(), 1);
  const start = Date.now();
  await server.nodeTunnelAbort('t-abort');
  const result = await openPromise;
  assert.ok(Date.now() - start < 5_000, 'open should fail immediately after abort');
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, 'aborted');
  assert.equal(server.getActiveTunnelCount(), 0);
  assert.equal(streamSignals[0]?.aborted, true, 'connect signal aborted immediately (closing WS)');
  await server.nodeTunnelAbort('no-such');
});

test('nodeTunnelOpen returns structured error if target service disconnects during handshake', async (t) => {
  const srv = await startBannerEchoServer(t, '');
  const { server } = openEnvRpcServer(t, {
    openTunnelStream: () => new Promise<DuplexType>(() => undefined),
  });
  const openPromise = server.nodeTunnelOpen({ tunnelId: 't-early', port: srv.port, timeoutMs: 15_000 });
  await delay(100);
  const start = Date.now();
  for (const socket of srv.sockets) socket.destroy();
  const result = await openPromise;
  assert.ok(Date.now() - start < 2_000, 'peer disconnect during handshake should fail immediately');
  assert.equal(result.ok, false);
  if (!result.ok) assert.ok(['connect_failed', 'aborted'].includes(result.error.code), `expected structured error, got ${result.error.code}`);
  assert.equal(server.getActiveTunnelCount(), 0);
});

test('nodeTunnelOpen rejects new tunnels while draining and destroys all on dispose', async (t) => {
  const srv = await startBannerEchoServer(t, '');
  const streams: PassThrough[] = [];
  const { server } = openEnvRpcServer(t, {
    openTunnelStream: async () => {
      const stream = new PassThrough();
      streams.push(stream);
      return stream;
    },
  });
  const a = await server.nodeTunnelOpen({ tunnelId: 't-a', port: srv.port });
  const b = await server.nodeTunnelOpen({ tunnelId: 't-b', port: srv.port });
  assert.equal(a.ok && b.ok, true);
  assert.equal(server.getActiveTunnelCount(), 2);

  server.setDraining(true);
  const rejected = await server.nodeTunnelOpen({ tunnelId: 't-c', port: srv.port });
  assert.equal(rejected.ok, false);
  assert.equal(!rejected.ok && rejected.error.code, 'node_draining', 'rejects new tunnel while draining (node_draining)');
  assert.equal(server.getActiveTunnelCount(), 2, 'in-flight tunnels are unaffected by draining');

  await server.dispose();
  assert.equal(server.getActiveTunnelCount(), 0);
  for (const stream of streams) assert.equal(stream.destroyed, true, 'all open streams must be destroyed');
  const afterDispose = await server.nodeTunnelOpen({ tunnelId: 't-d', port: srv.port });
  assert.equal(afterDispose.ok, false);
  assert.equal(!afterDispose.ok && afterDispose.error.code, 'aborted', 'rejects new tunnel after dispose (aborted)');
});

test('nodeTunnelOpen passes through explicit host (resolves localhost to connect to target service)', async (t) => {
  const srv = await startBannerEchoServer(t, 'HOST-BANNER\r\n');
  const { peers, openTunnelStream } = makePeerOpener();
  const { server } = openEnvRpcServer(t, { openTunnelStream });
  const opened = await server.nodeTunnelOpen({ tunnelId: 't-host', host: 'localhost', port: srv.port });
  assert.equal(opened.ok, true);
  const peer = peers[0]!;
  assert.ok((await readUntil(peer, 'HOST-BANNER')).includes('HOST-BANNER'), 'tunnel created with explicit host reads banner');
  peer.on('error', () => undefined);
  peer.destroy();
  const openedDefault = await server.nodeTunnelOpen({ tunnelId: 't-default', port: srv.port });
  assert.equal(openedDefault.ok, true);
  const peerDefault = peers[1]!;
  peerDefault.on('error', () => undefined);
  peerDefault.destroy();
});

test('nodeTunnelOpen normalizes host connect failures to connect_failed including target host:port', async (t) => {
  const probe = await startBannerEchoServer(undefined, 'x');
  const deadPort = probe.port;
  await probe.close();
  const { server } = openEnvRpcServer(t, { openTunnelStream: async () => new PassThrough() });
  const result = await server.nodeTunnelOpen({ tunnelId: 't-refused-host', host: 'localhost', port: deadPort });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error.code, 'connect_failed', 'connect failure normalizes to connect_failed');
    assert.match(result.error.message, new RegExp(`localhost:${deadPort}`), 'error message includes target host:port');
  }
});

test('openNodeTunnelStream fails fast on pre-aborted signal, re-checks generation on ok frame, and decodes Buffer[]/ArrayBuffer frames', async (t) => {
  // 1. decodeWsRawData handles string, Buffer, Buffer[], and ArrayBuffer safely and enforces maxBytes.
  assert.equal(decodeWsRawData([Buffer.from('{"type":'), Buffer.from('"ok"}')]), '{"type":"ok"}');
  const ab = new TextEncoder().encode('{"type":"ok"}').buffer;
  assert.equal(decodeWsRawData(ab), '{"type":"ok"}');
  assert.throws(
    () => decodeWsRawData([Buffer.alloc(10), Buffer.alloc(10)], 15),
    (err: unknown) => (err as { code?: string }).code === 'invalid',
  );

  // 2. Real WS tunnel handshake server.
  let wsConnections = 0;
  let active = true;
  let sendOkOnConnect = true;
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  t.onTestFinished(async () => {
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  });
  await new Promise<void>((resolve) => wss.once('listening', resolve));
  const port = (wss.address() as net.AddressInfo).port;
  const tunnelWsUrl = `ws://127.0.0.1:${port}`;

  wss.on('connection', (ws) => {
    wsConnections += 1;
    ws.once('message', () => {
      if (sendOkOnConnect) {
        setTimeout(() => {
          active = false;
          ws.send(JSON.stringify({ type: 'ok' }));
        }, 30);
      }
    });
  });

  // Pre-aborted signal must reject immediately without opening any WS connection.
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    openNodeTunnelStream({
      tunnelWsUrl,
      nodeId: 'n1',
      token: 'n1:sec',
      tunnelId: 't-preabort',
      isGenerationActive: () => true,
      signal: preAborted.signal,
    }),
    (err: unknown) => (err as { code?: string }).code === 'aborted',
  );
  assert.equal(wsConnections, 0, 'pre-aborted signal must not initiate WS connection');

  // If generation retires before { type: 'ok' } arrives, openNodeTunnelStream must reject instead of resolving Duplex.
  await assert.rejects(
    openNodeTunnelStream({
      tunnelWsUrl,
      nodeId: 'n1',
      token: 'n1:sec',
      tunnelId: 't-retired',
      isGenerationActive: () => active,
    }),
    (err: unknown) => (err as { code?: string }).code === 'aborted',
  );

  // Successful handoff returns Duplex and detaches handshake error guard cleanly.
  active = true;
  sendOkOnConnect = false;
  wss.removeAllListeners('connection');
  wss.on('connection', (ws) => {
    ws.once('message', () => {
      ws.send(JSON.stringify({ type: 'ok' }));
    });
  });
  const duplex = await openNodeTunnelStream({
    tunnelWsUrl,
    nodeId: 'n1',
    token: 'n1:sec',
    tunnelId: 't-ok',
    isGenerationActive: () => true,
  });
  duplex.on('error', () => undefined);
  duplex.destroy();
});
