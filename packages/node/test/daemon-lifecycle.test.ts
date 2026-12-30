import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'vitest';
import { sleep as delay, waitFor, withTimeout } from '@helmx/test-kit';
import { sanitizedHostEnv, useTempDir as makeDir, type CleanupRegistrar } from '@helmx/test-kit/node';
import { negotiateNodeProtocol, type NodeRegisterInput, type NodeRegisterResult } from '@helmx/protocol';
import { bindIdentityFromJoinToken, createNodeDaemon, parseJoinToken, readNodeIdentity, writeNodeIdentity } from '../src/index.js';
import { cliFail, openDaemon, openTokenHub, reservePort, runCli } from './helpers/node-cli-helpers.js';

type RegisterAck = (input: NodeRegisterInput) => NodeRegisterResult;
const ACCEPT_ALL: RegisterAck = input => ({ ok: true, heartbeatMs: 15_000, protocol: negotiateNodeProtocol(input) });

async function waitUntilReconnected(daemon: { waitUntilRegistered(ms?: number): Promise<boolean> }, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await daemon.waitUntilRegistered(Math.max(1, deadline - Date.now()))) return true;
    await delay(10);
  }
  return false;
}

async function openConnectedDaemon(
  t: CleanupRegistrar,
  opts: { prefix: string; nodeId: string; token?: string; ack?: RegisterAck; reconnectBaseDelayMs?: number; reconnectMaxDelayMs?: number; log?: (m: string) => void },
) {
  const dir = makeDir(t, opts.prefix);
  const hub = await openTokenHub(t, { register: opts.ack ?? ACCEPT_ALL });
  const daemon = await openDaemon(t, {
    hubUrl: hub.url, identity: { nodeId: opts.nodeId, token: opts.token ?? `${opts.nodeId}:sec` }, dataDir: dir,
    ...(opts.reconnectBaseDelayMs !== undefined ? { reconnectBaseDelayMs: opts.reconnectBaseDelayMs } : {}),
    ...(opts.reconnectMaxDelayMs !== undefined ? { reconnectMaxDelayMs: opts.reconnectMaxDelayMs } : {}),
    ...(opts.log ? { log: opts.log } : {}),
  });
  return { dir, hub, daemon };
}

test('reconnects after initial connection failure when Hub starts late', async (t) => {
  const dir = makeDir(t, 'helmx-dlc-firstfail-');
  const port = await reservePort();
  const logs: string[] = [];
  const daemon = await openDaemon(t, { hubUrl: `http://127.0.0.1:${port}`, identity: { nodeId: 'ff-1', token: 'ff-1:sec' }, dataDir: dir, reconnectBaseDelayMs: 20, reconnectMaxDelayMs: 60, log: (m) => logs.push(m) });
  await waitFor(() => logs.filter((line) => line.includes('reconnecting')).length >= 3, { timeoutMs: 10_000, message: 'multiple offline retries before Hub starts' });
  assert.deepEqual([daemon.isConnected(), await daemon.waitUntilRegistered(50)], [false, false]);

  const hub = await openTokenHub(t, { port, register: ACCEPT_ALL });
  assert.equal(await waitUntilReconnected(daemon), true, logs.join(' | '));
  assert.deepEqual([daemon.isConnected(), hub.registrations.length, hub.registrations[0]?.nodeId, await daemon.waitUntilRegistered(1_000)], [true, 1, 'ff-1', true]);
});

test('waitUntilRegistered returns false after disconnect and flips true on reconnect', async (t) => {
  let ack: RegisterAck = ACCEPT_ALL;
  const { hub, daemon } = await openConnectedDaemon(t, { prefix: 'helmx-dlc-wait-', nodeId: 'w-1', ack: (i) => ack(i), reconnectBaseDelayMs: 60, reconnectMaxDelayMs: 300 });
  assert.equal(await daemon.waitUntilRegistered(10_000), true);
  const before = hub.registrations.length;

  ack = () => ({ ok: false, heartbeatMs: 0, reason: 'maintenance' });
  hub.disconnectAll();
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline && daemon.isConnected()) await delay(50);
  assert.deepEqual([daemon.isConnected(), await daemon.waitUntilRegistered(300)], [false, false]);

  ack = ACCEPT_ALL;
  assert.equal(await waitUntilReconnected(daemon), true);
  assert.ok(daemon.isConnected() && hub.registrations.length > before);
});

test('daemon rejects invalid selections and enforces different capabilities on each generation', async t => {
  let mode: 'invalid' | 'upgrade' | 'business' = 'invalid';
  const logs: string[] = [];
  const { hub, daemon } = await openConnectedDaemon(t, {
    prefix: 'helmx-dlc-protocol-', nodeId: 'negotiation', reconnectBaseDelayMs: 50, log: line => logs.push(line),
    ack(input) {
      const protocol = negotiateNodeProtocol(input, mode === 'upgrade'
        ? { ...input, rpcRange: { min: 2, max: 2 } }
        : { ...input, upgradeRange: null, capabilities: { ...input.capabilities, envScanTree: false } });
      return { ok: true, heartbeatMs: 100, protocol: mode === 'invalid' ? { ...protocol, rpcVersion: 2 } : protocol };
    },
  });
  assert.equal(await daemon.waitUntilRegistered(), false);
  assert.match(daemon.lastRejectReason()!, /invalid negotiated/);
  mode = 'upgrade';
  assert.equal(await waitUntilReconnected(daemon), true);
  assert.ok(logs.some(line => line.includes('Only the verified upgrade channel')));
  assert.equal(daemon.currentProtocol()?.rpcVersion, null);
  const upgrade = hub.nodeRpc()!;
  await assert.rejects(upgrade.envFileInfo({ path: '.' }));
  assert.equal((await upgrade.nodeUpgrade!({})).ok, false);
  mode = 'business';
  hub.disconnectAll();
  await waitFor(() => hub.nodeRpc() !== upgrade && daemon.isConnected(), { timeoutMs: 5_000 });
  assert.equal(daemon.currentProtocol()?.upgradeVersion, null);
  const business = hub.nodeRpc()!;
  assert.equal((await business.envFileInfo({ path: '.' })).ok, true);
  await assert.rejects(business.envScanTree({ path: '.' }));
  await assert.rejects(business.nodeUpgrade!({}));
  assert.ok(logs.some(line => line.includes('manually')));
});

test('keeps at most one connection during repeated register rejections and recovers', async (t) => {
  let ack: RegisterAck = () => ({ ok: false, heartbeatMs: 0, reason: 'rejected' });
  const { hub, daemon } = await openConnectedDaemon(t, {
    prefix: 'helmx-dlc-reject-', nodeId: 'r-1', token: 'r-1:wrong', ack: (i) => ack(i),
    reconnectBaseDelayMs: 20, reconnectMaxDelayMs: 50,
  });
  assert.equal(await daemon.waitUntilRegistered(5_000), false);
  await waitFor(() => {
    assert.ok(hub.openSockets.size <= 1);
    assert.equal(daemon.isConnected(), false);
    return hub.registrations.length >= 4;
  }, { timeoutMs: 5_000, intervalMs: 10, message: 'repeated registration attempts' });
  ack = ACCEPT_ALL;
  assert.equal(await waitUntilReconnected(daemon), true);
});

test('close awaits generation cleanup (kills active envExec) and daemon shellEnv carries HELMX_HUB_URL/HELMX_DATA_DIR', async (t) => {
  const { dir, hub, daemon } = await openConnectedDaemon(t, { prefix: 'helmx-dlc-close-', nodeId: 'c-1' });
  assert.equal(await daemon.waitUntilRegistered(10_000), true);
  const rpc = hub.nodeRpc()!;
  const pending = rpc.envExec({
    execId: 'long-1', timeout: 120,
    command: [process.execPath, '-e', 'console.log(JSON.stringify([process.env.HELMX_HUB_URL, process.env.HELMX_DATA_DIR])); setInterval(() => {}, 1000)'],
  }).catch((e: unknown) => ({ ok: false as const, error: { code: 'closed', message: String(e) } }));
  const output = () => hub.execOutputs.filter((e) => e.stream === 'stdout').map((e) => e.text).join('');
  await waitFor(() => output().includes('\n'), { timeoutMs: 10_000, message: 'envExec must be running before close' });
  assert.deepEqual(JSON.parse(output()), [hub.url, dir]);
  const start = Date.now();
  await daemon.close();
  assert.ok(Date.now() - start < 15_000);
  const result = await withTimeout(pending, 8_000, 'envExec must settle after close');
  assert.equal(result.ok, false);
  await daemon.close();
});

test('identity validation: readNodeIdentity, parseJoinToken, bindIdentityFromJoinToken, writeNodeIdentity, createNodeDaemon', async (t) => {
  const dir = makeDir(t, 'helmx-dlc-badid-');
  const file = path.join(dir, 'node.json');
  for (const value of [
    'not-an-object', null, [], { nodeId: 123, token: 'x:sec' }, { nodeId: 'ok-node', token: '' },
    { nodeId: 'ok-node', token: 'other-node:secret' }, { nodeId: 'ok-node', token: 'ok-node:line\nbreak' },
    { nodeId: 'ok-node', token: 'ok-node:has space' }, { nodeId: 'ok-node', token: '  padded:sec  ' },
    { nodeId: 'local', token: 'local:x' }, { nodeId: 'bad id', token: 'a:sec' },
    { nodeId: 'ok-node', token: 'a:sec', hubUrl: 'ftp://hub:3202' },
    { nodeId: 'ok-node', token: 'a:sec', hubUrl: 'http://user:pass@hub:3202' },
    { nodeId: 'ok-node', token: 'a:sec', hubUrl: 'http://hub:3202/#frag' },
  ]) {
    await fs.writeFile(file, JSON.stringify(value), 'utf8');
    await assert.rejects(readNodeIdentity(dir), { name: 'Error' });
  }
  await fs.writeFile(file, JSON.stringify({ nodeId: 'ok-node', token: 'ok-node:sec', hubUrl: 'http://127.0.0.1:3202' }), 'utf8');
  assert.equal((await readNodeIdentity(dir))?.nodeId, 'ok-node');

  for (const bad of ['local:secret', ' node-1:secret', 'node-1:secret ', 'node-1:\n', 'node-1:sec\x00ret', 'local:']) assert.equal(parseJoinToken(bad), null);
  assert.deepEqual(parseJoinToken('node.9_x:s3c'), { nodeId: 'node.9_x', secret: 's3c' });

  const d2 = makeDir(t, 'helmx-dlc-bind-');
  await assert.rejects(bindIdentityFromJoinToken(d2, 'n-1:sec', 'ftp://x'), /protocol must be http/);
  await assert.rejects(bindIdentityFromJoinToken(d2, 'n-1:sec', 'http://u:p@x'), /userinfo/);
  const secret = 'supersecretvalue';
  await assert.rejects(bindIdentityFromJoinToken(d2, `bad id:${secret}`, 'http://127.0.0.1:3202'), (e: Error) => !e.message.includes('bad ') && !e.message.includes(secret));
  assert.equal(await readNodeIdentity(d2), null);

  for (const id of [{ nodeId: 'local', token: 'x' }, { nodeId: 'n', token: '' }, { nodeId: 'n', token: 'n:s', hubUrl: 'javascript:alert(1)' }]) {
    await assert.rejects(writeNodeIdentity(d2, id), /invalid node identity/);
  }
  assert.equal(await readNodeIdentity(d2), null);

  for (const [opts, pat] of [
    [{ hubUrl: 'http://127.0.0.1:3202', identity: { nodeId: 'local', token: 'x' }, dataDir: d2 }, /invalid node identity/],
    [{ hubUrl: 'http://127.0.0.1:3202', identity: { nodeId: 'n-1', token: 'n-1:s', hubUrl: 'http://u:p@h' }, dataDir: d2 }, /invalid node identity/],
    [{ hubUrl: 'ftp://127.0.0.1:3202', identity: { nodeId: 'n-1', token: 'n-1:s' }, dataDir: d2 }, /protocol must be http/],
  ] as const) await assert.rejects(createNodeDaemon(opts), pat);
});

test('concurrent bindIdentityFromJoinToken succeeds for exactly one caller; stale dead-PID lock recovers automatically', async (t) => {
  const dir = makeDir(t, 'helmx-dlc-race-');
  const results = await Promise.allSettled([
    bindIdentityFromJoinToken(dir, 'race-a:sec-a', 'http://127.0.0.1:3202'),
    bindIdentityFromJoinToken(dir, 'race-b:sec-b', 'http://127.0.0.1:3202'),
    bindIdentityFromJoinToken(dir, 'race-c:sec-c', 'http://127.0.0.1:3202'),
  ]);
  const fulfilled = results.filter((r) => r.status === 'fulfilled');
  const rejected = results.filter((r) => r.status === 'rejected');
  assert.deepEqual([fulfilled.length, rejected.length], [1, 2]);
  for (const r of rejected) assert.match(r.reason instanceof Error ? r.reason.message : String(r.reason), /already bound to node|concurrent identity bind conflict/);
  const identity = await readNodeIdentity(dir);
  assert.ok(identity !== null && ['race-a', 'race-b', 'race-c'].includes(identity.nodeId) && fulfilled[0]?.value.nodeId === identity.nodeId);
  assert.equal(await fs.stat(path.join(dir, 'node.json.lock')).then(() => true, () => false), false);

  const staleDir = makeDir(t, 'helmx-dlc-stalelock-');
  await fs.writeFile(path.join(staleDir, 'node.json.lock'), '99999999 dead-owner\n', 'utf8');
  assert.equal((await bindIdentityFromJoinToken(staleDir, 'stale-rec:sec', 'http://127.0.0.1:3202')).nodeId, 'stale-rec');
  assert.equal(await fs.stat(path.join(staleDir, 'node.json.lock')).then(() => true, () => false), false);
});

test('registration rejection logs exact Hub reason, start -d fails non-zero, human status renders key-value lines', async (t) => {
  const logs: string[] = [];
  const { dir, hub, daemon } = await openConnectedDaemon(t, {
    prefix: 'helmx-dlc-reject-reason-', nodeId: 'rej-1', token: 'rej-1:bad',
    ack: () => ({ ok: false, heartbeatMs: 0, reason: 'invalid_token_revoked' }),
    reconnectBaseDelayMs: 200, reconnectMaxDelayMs: 500, log: (m) => logs.push(m),
  });
  assert.deepEqual([await daemon.waitUntilRegistered(5_000), daemon.lastRejectReason(), logs.some((l) => l.includes('invalid_token_revoked'))], [false, 'invalid_token_revoked', true]);
  await daemon.close();

  const rejErr = await cliFail(['start', '-d', '--hub', hub.url, '--token', 'rej-cli:bad', '--data-dir', dir, '--json'], { env: sanitizedHostEnv() });
  assert.equal(rejErr.code, 'registration_rejected');
  assert.match(rejErr.message, /invalid_token_revoked/);

  const statusRes = await runCli(['status', '--data-dir', dir], { env: sanitizedHostEnv() });
  assert.equal(statusRes.code, 0);
  assert.match(statusRes.out, /identity:\s+bound \(nodeId=rej-cli\)/);
  assert.match(statusRes.out, /daemon:\s+not running/);
  assert.ok(!statusRes.out.trimStart().startsWith('{'));
});
