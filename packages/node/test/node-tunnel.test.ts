import assert from 'node:assert/strict';
import { PassThrough, type Duplex } from 'node:stream';
import { test } from 'vitest';
import { deferred, sleep as delay, withTimeout } from '@helmx/test-kit';
import type { CleanupRegistrar } from '@helmx/test-kit/node';
import { openNodeWsStream } from '../src/daemon/ws-stream-client.js';
import { decodeWsRawData } from '@helmx/env-io';
import {
  assertRpcErr,
  duplexPair,
  openEnvRpcServer,
  startTcpServer,
  startWsServer,
} from './helpers/node-cli-helpers.js';

function readUntil(stream: Duplex, expected?: string | number) {
  const result = deferred<string>();
  let buf = '';
  const onData = (chunk: Buffer) => {
    buf += chunk.toString();
    if (typeof expected === 'string' ? buf.includes(expected) : expected !== undefined && buf.length >= expected) result.resolve(buf);
  };
  const onEnd = () => result.resolve(buf);
  stream.on('data', onData);
  stream.once('end', onEnd).once('close', onEnd);
  return withTimeout(result.promise, typeof expected === 'string' ? 5_000 : 10_000, 'tunnel read timed out').finally(() => {
    stream.off('data', onData).off('end', onEnd).off('close', onEnd);
  });
}

function tunnelClient(t: CleanupRegistrar, port: number, delayMs = 0) {
  let peer: Duplex;
  const { server } = openEnvRpcServer(t, {
    openTunnelStream: async () => {
      if (delayMs > 0) await delay(delayMs);
      const [nodeSide, peerSide] = duplexPair();
      peer = peerSide.on('error', () => undefined);
      return nodeSide;
    },
  });
  return async (tunnelId: string, host?: string) => {
    assert.equal((await server.nodeTunnelOpen({ tunnelId, port, ...(host ? { host } : {}) })).ok, true);
    return peer;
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
  const peer = await tunnelClient(t, srv.port, 150)('t-banner');
  assert.ok((await readUntil(peer, banner)).includes(banner));
  peer.write('ping-through-tunnel');
  assert.ok((await readUntil(peer, 'ping-through-tunnel')).includes('ping-through-tunnel'));
  assert.ok(srv.received.some((c) => c.toString().includes('ping-through-tunnel')));
  peer.destroy();

  const srvHost = await startBannerEchoServer(t, 'HOST-BANNER\r\n');
  const open = tunnelClient(t, srvHost.port);
  const explicit = await open('t-host', 'localhost');
  assert.ok((await readUntil(explicit, 'HOST-BANNER')).includes('HOST-BANNER'));
  explicit.destroy();
  (await open('t-default')).destroy();

  const srvBig = await startBannerEchoServer(t, '');
  const bigPeer = await tunnelClient(t, srvBig.port)('t-big');
  const payload = 'A'.repeat(4 * 1024 * 1024);
  const echoedBig = readUntil(bigPeer, payload.length);
  bigPeer.write(payload);
  assert.equal(await echoedBig, payload);
  bigPeer.destroy();

  const response = 'R'.repeat(2 * 1024 * 1024);
  const endSrv = await startTcpServer(t, (socket) => {
    socket.on('data', (c) => { if (c.toString().includes('req')) socket.end(response); });
  });
  const endPeer = await tunnelClient(t, endSrv.port)('t-flush');
  const got = readUntil(endPeer);
  endPeer.end('req');
  assert.equal(await got, response);
});

test('nodeTunnelOpen handshake interruption: dispose, abort, and peer disconnect settle immediately without leaks', async (t) => {
  for (const mode of ['dispose', 'abort', 'early'] as const) {
    const connected = deferred();
    const streamOpened = deferred<AbortSignal>();
    const stream = deferred<Duplex>();
    const srv = await startTcpServer(t, () => connected.resolve());
    const { server } = openEnvRpcServer(t, {
      openTunnelStream: (_id, signal) => {
        streamOpened.resolve(signal!);
        if (mode === 'dispose') {
          signal?.addEventListener('abort', () => stream.reject(Object.assign(new Error('aborted'), { code: 'aborted' })), { once: true });
        }
        return stream.promise;
      },
    });
    const tunnelId = `t-${mode}`;
    const opening = server.nodeTunnelOpen({ tunnelId, port: srv.port, timeoutMs: 15_000 });
    await connected.promise;
    if (mode !== 'dispose') await streamOpened.promise;
    assert.equal(server.getActiveTunnelCount(), 1);
    const started = Date.now();
    if (mode === 'dispose') await server.dispose();
    else if (mode === 'abort') await server.nodeTunnelAbort(tunnelId);
    else for (const socket of srv.sockets) socket.destroy();
    const result = await opening;
    assert.ok(Date.now() - started < (mode === 'early' ? 2_000 : 5_000), mode);
    assert.equal(result.ok, false);
    if (mode === 'early') assert.ok(['connect_failed', 'aborted'].includes(result.error.code));
    else assertRpcErr(result, 'aborted');
    assert.equal(server.getActiveTunnelCount(), 0);
    if (mode === 'dispose') {
      stream.resolve(new PassThrough());
      await delay(50);
      assert.equal(server.getActiveTunnelCount(), 0);
    } else if (mode === 'abort') {
      assert.equal((await streamOpened.promise).aborted, true);
      await server.nodeTunnelAbort('no-such');
    }
  }
});

test('a late handshake after cancellation cannot replace or close a new tunnel with the same id', async (t) => {
  const { port } = await startBannerEchoServer(t, '');
  const entered = deferred();
  const late = deferred<Duplex>();
  const current = new PassThrough();
  const { server } = openEnvRpcServer(t, {
    openTunnelStream: async (_id, signal) => {
      if (firstSignal) return current;
      firstSignal = signal;
      entered.resolve();
      return late.promise;
    },
  });
  let firstSignal: AbortSignal | undefined;
  const input = { tunnelId: 'reused', port };
  const opening = server.nodeTunnelOpen(input);
  await entered.promise;
  assertRpcErr(await server.nodeTunnelOpen(input), 'invalid', /already active/);
  await server.nodeTunnelAbort(input.tunnelId);
  assertRpcErr(await opening, 'aborted');
  assert.equal(firstSignal?.aborted, true);
  assert.equal((await server.nodeTunnelOpen(input)).ok, true);
  const stale = new PassThrough();
  const closed = new Promise<void>((resolve) => stale.once('close', resolve));
  late.resolve(stale);
  await withTimeout(closed, 2_000, 'late stream was not destroyed');
  assert.equal(current.destroyed, false);
  assert.equal(server.getActiveTunnelCount(), 1);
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

test('openNodeWsStream tunnel: decodeWsRawData, pre-aborted signal, retired generation, and ok handoff', async (t) => {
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

  const open = (tunnelId: string, signal?: AbortSignal) =>
    openNodeWsStream({ label: 'tunnel', wsUrl, nodeId: 'n1', token: 'n1:sec', id: tunnelId, signal, isGenerationActive: () => active });
  await assert.rejects(open('t-preabort', AbortSignal.abort()), { code: 'aborted' });
  assert.equal(wsConnections, 0);
  await assert.rejects(open('t-retired'), { code: 'aborted' });

  active = true;
  retireOnOk = false;
  const duplex = await open('t-ok');
  duplex.on('error', () => undefined);
  duplex.destroy();
});
