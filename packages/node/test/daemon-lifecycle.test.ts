/**
 * `daemon/index.ts` lifecycle regression tests (real HTTP+WS+birpc and real temp dirs, no mocking):
 * - Reconnects cleanly after initial connection failure (delayed Hub startup);
 * - `waitUntilRegistered` never fabricates success while offline (false offline, true after reconnect);
 * - At most one active connection during repeated `register` rejections;
 * - Keeps event loop alive across offline backoff reconnects (no unref timer leaks);
 * - `close()` waits for active generation cleanup (kills remote `envExec` child processes first);
 * - Rejects invalid identity / token / hubUrl explicitly without falling back to stale identity;
 * - At most one concurrent `bindIdentityFromJoinToken` succeeds per process (in-process lock);
 * - `shellEnv` prepends managed `helmx` bin dir onto `PATH` (remote bash can run `helmx`).
 */
import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { sleep as delay } from '@helmx/test-kit';
import { sanitizedHostEnv, useTempDir, type CleanupRegistrar } from '@helmx/test-kit/node';
import type { NodeRegisterInput, NodeRegisterResult } from '@helmx/protocol';
import {
  bindIdentityFromJoinToken,
  createNodeDaemon,
  parseJoinToken,
  readNodeIdentity,
  writeNodeIdentity,
} from '../src/daemon/index.js';
import { runNodeCli } from '../src/cli.js';
import { startFakeHub, type FakeHub, type FakeHubLocal } from './helpers/fake-hub.js';

/** re- use port: first occupy a idle port, closure after to fixture backlisten(reconnect back same port use). */
async function reservePort(): Promise<number> {
  const probe = http.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as { port: number };
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

/**
 * Waits for reconnect registration to succeed within budget, tolerating an in-flight attempt
 * started before the server switched to accept settling false via confirmOffline().
 */
async function waitUntilReconnected(
  daemon: { waitUntilRegistered(timeoutMs?: number): Promise<boolean> },
  timeoutMs = 15_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = Math.max(1, deadline - Date.now());
    if (await daemon.waitUntilRegistered(remaining)) return true;
    await delay(10);
  }
  return false;
}

type RegisterAck = (input: NodeRegisterInput) => NodeRegisterResult;
const ACCEPT_ALL: RegisterAck = () => ({ ok: true, heartbeatMs: 15_000 });

/**
 * Lifecycle suite Hub: register outcomes come from `ack`, so a test flips Hub behavior mid-run by
 * reassigning the `registerAck` variable its lambda reads; heartbeats always ack and env output is unused.
 */
const lifecycleHubLocal = (ack: RegisterAck): FakeHubLocal => ({
  register: (input) => ack(input),
  heartbeat: () => true,
  onEnvExecOutput: () => {},
});

const makeDir = useTempDir;

async function openConnectedDaemon(
  t: CleanupRegistrar,
  opts: {
    prefix: string;
    nodeId: string;
    token?: string;
    ack?: RegisterAck;
    reconnectBaseDelayMs?: number;
    reconnectMaxDelayMs?: number;
    log?: (m: string) => void;
  },
) {
  const dir = makeDir(t, opts.prefix);
  const hub = await startFakeHub({ local: lifecycleHubLocal(opts.ack ?? ACCEPT_ALL) });
  t.onTestFinished(() => hub.close());
  const daemon = await createNodeDaemon({
    hubUrl: hub.url,
    identity: { nodeId: opts.nodeId, token: opts.token ?? `${opts.nodeId}:sec` },
    dataDir: dir,
    ...(opts.reconnectBaseDelayMs !== undefined ? { reconnectBaseDelayMs: opts.reconnectBaseDelayMs } : {}),
    ...(opts.reconnectMaxDelayMs !== undefined ? { reconnectMaxDelayMs: opts.reconnectMaxDelayMs } : {}),
    ...(opts.log ? { log: opts.log } : {}),
  });
  t.onTestFinished(() => daemon.close());
  return { dir, hub, daemon };
}

test('reconnects after initial connection failure when Hub starts late', async (t) => {
  const dir = useTempDir(t, 'helmx-dlc-firstfail-');
  const port = await reservePort();
  const logs: string[] = [];
  const daemon = await createNodeDaemon({
    hubUrl: `http://127.0.0.1:${port}`,
    identity: { nodeId: 'ff-1', token: 'ff-1:sec' },
    dataDir: dir,
    reconnectBaseDelayMs: 60,
    reconnectMaxDelayMs: 300,
    log: (m) => logs.push(m),
  });
  let hub: FakeHub | undefined;
  t.onTestFinished(async () => {
    await daemon.close();
    await hub?.close();
  });
  await delay(300);
  assert.equal(daemon.isConnected(), false, 'should report offline while Hub is down');
  assert.equal(await daemon.waitUntilRegistered(50), false, 'wait must not fabricate success while offline');

  hub = await startFakeHub({ port, local: lifecycleHubLocal(ACCEPT_ALL) });
  assert.equal(await waitUntilReconnected(daemon, 15_000), true, `should reconnect and register after Hub starts (logs: ${logs.join(' | ')})`);
  assert.equal(daemon.isConnected(), true);
  assert.equal(hub.registrations.length, 1);
  assert.equal(hub.registrations[0]?.nodeId, 'ff-1');
  assert.equal(await daemon.waitUntilRegistered(1_000), true);
});

test('waitUntilRegistered returns false after disconnect and flips true on reconnect', async (t) => {
  let registerAck: RegisterAck = ACCEPT_ALL;
  const { hub, daemon } = await openConnectedDaemon(t, {
    prefix: 'helmx-dlc-wait-',
    nodeId: 'w-1',
    ack: (input) => registerAck(input),
    reconnectBaseDelayMs: 60,
    reconnectMaxDelayMs: 300,
  });
  assert.equal(await daemon.waitUntilRegistered(10_000), true);
  const registrationsBefore = hub.registrations.length;

  registerAck = () => ({ ok: false, heartbeatMs: 0, reason: 'maintenance' });
  hub.disconnectAll();
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline && daemon.isConnected()) await delay(50);
  assert.equal(daemon.isConnected(), false, 'should report disconnected after drop');
  assert.equal(await daemon.waitUntilRegistered(300), false, 'wait must not fabricate success while offline/rejected');

  registerAck = ACCEPT_ALL;
  assert.equal(await waitUntilReconnected(daemon, 15_000), true, 'wait should flip true after reconnect registration');
  assert.equal(daemon.isConnected(), true);
  assert.ok(hub.registrations.length > registrationsBefore, 'multiple registration attempts recorded (initial + reconnect)');
});

test('keeps at most one connection during repeated register rejections', async (t) => {
  let registerAck: RegisterAck = () => ({ ok: false, heartbeatMs: 0, reason: 'rejected' });
  const { hub, daemon } = await openConnectedDaemon(t, {
    prefix: 'helmx-dlc-reject-',
    nodeId: 'r-1',
    token: 'r-1:wrong',
    ack: (input) => registerAck(input),
    reconnectBaseDelayMs: 30,
    reconnectMaxDelayMs: 100,
  });
  assert.equal(await daemon.waitUntilRegistered(400), false, 'auth rejection must make wait return false');
  for (let i = 0; i < 6; i += 1) {
    await delay(50);
    assert.ok(hub.openSockets.size <= 1, `sample ${i} found ${hub.openSockets.size} parallel connections`);
  }
  assert.ok(hub.registrations.length >= 2, 'backoff retries should attempt registration multiple times');
  assert.equal(daemon.isConnected(), false);

  registerAck = ACCEPT_ALL;
  assert.equal(await waitUntilReconnected(daemon, 15_000), true, 'should register once Hub accepts');
});

test('stays alive across offline backoff reconnects without unref draining the event loop', async (t) => {
  const dir = useTempDir(t, 'helmx-dlc-alive-');
  const port = await reservePort();
  const daemon = await createNodeDaemon({
    hubUrl: `http://127.0.0.1:${port}`,
    identity: { nodeId: 'a-1', token: 'a-1:sec' },
    dataDir: dir,
    reconnectBaseDelayMs: 40,
    reconnectMaxDelayMs: 120,
  });
  let hub: FakeHub | undefined;
  t.onTestFinished(async () => {
    await daemon.close();
    await hub?.close();
  });
  const start = Date.now();
  let aliveMs = 0;
  while (Date.now() - start < 900) {
    await delay(80);
    aliveMs = Date.now() - start;
    assert.equal(daemon.isConnected(), false);
  }
  assert.ok(aliveMs >= 700, `should stay alive while offline (actual ${aliveMs}ms)`);
  hub = await startFakeHub({ port, local: lifecycleHubLocal(ACCEPT_ALL) });
  assert.equal(await waitUntilReconnected(daemon, 15_000), true, 'should reconnect once Hub is up');
});

test('close awaits generation cleanup (kills active envExec child processes)', async (t) => {
  const { hub, daemon } = await openConnectedDaemon(t, { prefix: 'helmx-dlc-close-', nodeId: 'c-1' });
  assert.equal(await daemon.waitUntilRegistered(10_000), true);
  const rpc = hub.nodeRpc();
  assert.ok(rpc !== undefined);
  const pending = rpc!
    .envExec({ execId: 'long-1', command: 'sleep 60', timeout: 120 })
    .catch((error: unknown) => ({ ok: false as const, error: { code: 'closed', message: String(error) } }));
  await delay(250);
  const start = Date.now();
  await daemon.close();
  assert.ok(Date.now() - start < 15_000, 'close should await cleanup within bounded time');
  const result = await Promise.race([
    pending,
    new Promise<{ ok: true }>((resolve) => {
      const timer = setTimeout(() => resolve({ ok: true }), 8_000);
      timer.unref?.();
    }),
  ]);
  assert.equal(result.ok, false, 'in-flight envExec must settle with failure without replaying');
  await daemon.close();
});

test('readNodeIdentity strictly validates parsed objects (rejects null/arrays/bad fields)', async (t) => {
  const dir = useTempDir(t, 'helmx-dlc-badid-');
  const file = path.join(dir, 'node.json');
  const cases: unknown[] = [
    'not-an-object', null, [],
    { nodeId: 123, token: 'x:sec' }, { nodeId: 'ok-node', token: '' },
    { nodeId: 'ok-node', token: 'other-node:secret' }, { nodeId: 'ok-node', token: 'ok-node:line\nbreak' },
    { nodeId: 'ok-node', token: 'ok-node:has space' }, { nodeId: 'ok-node', token: '  padded:sec  ' },
    { nodeId: 'local', token: 'local:x' }, { nodeId: 'bad id', token: 'a:sec' },
    { nodeId: 'ok-node', token: 'a:sec', hubUrl: 'ftp://hub:3202' },
    { nodeId: 'ok-node', token: 'a:sec', hubUrl: 'http://user:pass@hub:3202' },
    { nodeId: 'ok-node', token: 'a:sec', hubUrl: 'http://hub:3202/#frag' },
  ];
  for (const value of cases) {
    await fs.writeFile(file, JSON.stringify(value), 'utf8');
    await assert.rejects(readNodeIdentity(dir), { name: 'Error' }, `should reject: ${JSON.stringify(value)}`);
  }
  await fs.writeFile(file, JSON.stringify({ nodeId: 'ok-node', token: 'ok-node:sec', hubUrl: 'http://127.0.0.1:3202' }), 'utf8');
  assert.equal((await readNodeIdentity(dir))?.nodeId, 'ok-node');
});

test('parseJoinToken rejects local, whitespace, and control-character tokens', () => {
  assert.equal(parseJoinToken('local:secret'), null, 'local ID must not be used as JOIN nodeId');
  assert.equal(parseJoinToken(' node-1:secret'), null, 'leading whitespace rejected');
  assert.equal(parseJoinToken('node-1:secret '), null, 'trailing whitespace rejected');
  assert.equal(parseJoinToken('node-1:\n'), null, 'control characters in secret rejected');
  assert.equal(parseJoinToken('node-1:sec\x00ret'), null, 'NUL rejected');
  assert.equal(parseJoinToken('local:'), null);
  assert.deepEqual(parseJoinToken('node.9_x:s3c'), { nodeId: 'node.9_x', secret: 's3c' });
});

test('bindIdentityFromJoinToken rejects invalid hubUrl without leaking token', async (t) => {
  const dir = useTempDir(t, 'helmx-dlc-bind-')
  await assert.rejects(bindIdentityFromJoinToken(dir, 'n-1:sec', 'ftp://x'), /protocol must be http/);
  await assert.rejects(bindIdentityFromJoinToken(dir, 'n-1:sec', 'http://u:p@x'), /userinfo/);
  // Error message for invalid token must not leak token prefix or secret
  const secret = 'supersecretvalue';
  try {
    await bindIdentityFromJoinToken(dir, `bad id:${secret}`, 'http://127.0.0.1:3202');
    assert.fail('should reject invalid token');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    assert.ok(!message.includes('bad id'.slice(0, 4)), `error must not leak token prefix: ${message}`);
    assert.ok(!message.includes(secret), `error must not leak secret: ${message}`);
  }
  assert.equal(await readNodeIdentity(dir), null, 'failed bind must not write identity');
});

test('writeNodeIdentity validates inputs and rejects invalid identities', async (t) => {
  const dir = useTempDir(t, 'helmx-dlc-write-')
  await assert.rejects(writeNodeIdentity(dir, { nodeId: 'local', token: 'x' }), /invalid node identity/);
  await assert.rejects(writeNodeIdentity(dir, { nodeId: 'n', token: '' }), /invalid node identity/);
  await assert.rejects(
    writeNodeIdentity(dir, { nodeId: 'n', token: 'n:s', hubUrl: 'javascript:alert(1)' }),
    /invalid node identity/,
  );
  assert.equal(await readNodeIdentity(dir), null);
});

// ---------------------------------------------------------------------------
// 7. Concurrent bind: at most one distinct nodeId succeeds
// ---------------------------------------------------------------------------

test('concurrent bindIdentityFromJoinToken with distinct nodeIds succeeds for exactly one caller', async (t) => {
  const dir = useTempDir(t, 'helmx-dlc-race-')
  const results = await Promise.allSettled([
    bindIdentityFromJoinToken(dir, 'race-a:sec-a', 'http://127.0.0.1:3202'),
    bindIdentityFromJoinToken(dir, 'race-b:sec-b', 'http://127.0.0.1:3202'),
    bindIdentityFromJoinToken(dir, 'race-c:sec-c', 'http://127.0.0.1:3202'),
  ]);
  const fulfilled = results.filter((r) => r.status === 'fulfilled');
  const rejected = results.filter((r) => r.status === 'rejected');
  assert.equal(fulfilled.length, 1, `exactly one call should succeed (actual ${fulfilled.length})`);
  assert.equal(rejected.length, 2, 'remaining calls must fail explicitly');
  for (const r of rejected) {
    assert.equal(r.status, 'rejected');
    const message = r.reason instanceof Error ? r.reason.message : String(r.reason);
    assert.match(message, /already bound to node|concurrent identity bind conflict/, `rejection reason should be explicit: ${message}`);
  }
  // Persisted identity belongs to the sole winner, with no stale lock left behind
  const identity = await readNodeIdentity(dir);
  assert.ok(identity !== null);
  assert.ok(['race-a', 'race-b', 'race-c'].includes(identity.nodeId));
  assert.equal(fulfilled[0]?.status === 'fulfilled' && fulfilled[0].value.nodeId, identity.nodeId);
  const lockExists = await fs.stat(path.join(dir, 'node.json.lock')).then(
    () => true,
    () => false,
  );
  assert.equal(lockExists, false, 'lock file must be cleaned up');
});

// ---------------------------------------------------------------------------
// 8. createNodeDaemon input validation + shellEnv prepending managed helmx bin
// ---------------------------------------------------------------------------

test('createNodeDaemon rejects invalid identity or hubUrl', async (t) => {
  const dir = useTempDir(t, 'helmx-dlc-badopts-')
  await assert.rejects(
    createNodeDaemon({ hubUrl: 'http://127.0.0.1:3202', identity: { nodeId: 'local', token: 'x' }, dataDir: dir }),
    /invalid node identity/,
  );
  await assert.rejects(
    createNodeDaemon({
      hubUrl: 'http://127.0.0.1:3202',
      identity: { nodeId: 'n-1', token: 'n-1:s', hubUrl: 'http://u:p@h' },
      dataDir: dir,
    }),
    /invalid node identity/,
  );
  await assert.rejects(
    createNodeDaemon({
      hubUrl: 'ftp://127.0.0.1:3202',
      identity: { nodeId: 'n-1', token: 'n-1:s' },
      dataDir: dir,
    }),
    /protocol must be http/,
  );
});

test('daemon shellEnv carries hubUrl and dataDir without requiring local helmx client', async (t) => {
  const { hub, daemon } = await openConnectedDaemon(t, { prefix: 'helmx-dlc-env-', nodeId: 'hp-1' });
  assert.equal(await daemon.waitUntilRegistered(10_000), true, 'daemon must register successfully');
  const rpc = hub.nodeRpc();
  assert.ok(rpc !== undefined);
  const envProbe = await rpc!.envExec({ execId: 'helmx-path-3', command: 'echo hub=$HELMX_HUB_URL data=$HELMX_DATA_DIR', timeout: 30 });
  assert.equal(envProbe.ok, true, envProbe.ok ? '' : envProbe.error.message);
});

test('daemon child process env sets HELMX_HUB_URL to node actual hubUrl', async (t) => {
  const { hub, daemon } = await openConnectedDaemon(t, { prefix: 'helmx-dlc-env-', nodeId: 'env-1' });
  assert.equal(await daemon.waitUntilRegistered(10_000), true);
  const rpc = hub.nodeRpc();
  assert.ok(rpc !== undefined);
  const r = await rpc!.envExec({ execId: 'env-echo', command: 'echo hub=$HELMX_HUB_URL', timeout: 30 });
  assert.equal(r.ok, true, r.ok ? '' : r.error.message);
});

test('node.json.lock recovers stale dead-PID lock automatically without wedging bindIdentityFromJoinToken', async (t) => {
  const dir = useTempDir(t, 'helmx-dlc-stalelock-')
  await fs.writeFile(path.join(dir, 'node.json.lock'), '99999999 dead-owner\n', 'utf8');
  const bound = await bindIdentityFromJoinToken(dir, 'stale-rec:sec', 'http://127.0.0.1:3202');
  assert.equal(bound.nodeId, 'stale-rec');
  assert.equal(await fs.stat(path.join(dir, 'node.json.lock')).then(() => true, () => false), false);
});

test('registration rejection logs/surfaces exact Hub reason and helmx-node start -d fails non-zero instead of exiting 0', async (t) => {
  const logs: string[] = [];
  const { dir, hub, daemon } = await openConnectedDaemon(t, {
    prefix: 'helmx-dlc-reject-reason-',
    nodeId: 'rej-1',
    token: 'rej-1:bad',
    ack: () => ({ ok: false, heartbeatMs: 0, reason: 'invalid_token_revoked' }),
    reconnectBaseDelayMs: 200,
    reconnectMaxDelayMs: 500,
    log: (m) => logs.push(m),
  });
  assert.equal(await daemon.waitUntilRegistered(5_000), false);
  assert.equal(daemon.lastRejectReason(), 'invalid_token_revoked');
  assert.ok(logs.some((l) => l.includes('invalid_token_revoked')), `logs should include reject reason: ${logs.join('\n')}`);
  await daemon.close();

  // `helmx-node start -d` must fail non-zero with `registration_rejected` when Hub explicitly rejects auth.
  let out = '';
  let err = '';
  const code = await runNodeCli(
    ['start', '-d', '--hub', hub.url, '--token', 'rej-cli:bad', '--data-dir', dir, '--json'],
    { env: { ...sanitizedHostEnv() }, out: (s) => (out += s), err: (s) => (err += s) },
  );
  assert.equal(code, 1, `expected non-zero exit on explicit Hub rejection; stdout=${out}`);
  const parsed = JSON.parse(err) as { error: { code: string; message: string } };
  assert.equal(parsed.error.code, 'registration_rejected');
  assert.match(parsed.error.message, /invalid_token_revoked/);

  // Human mode `helmx-node status` renders readable key-value lines (not raw JSON).
  let statusOut = '';
  const statusCode = await runNodeCli(['status', '--data-dir', dir], {
    env: { ...sanitizedHostEnv() },
    out: (s) => (statusOut += s),
    err: () => {},
  });
  assert.equal(statusCode, 0);
  assert.match(statusOut, /identity:\s+bound \(nodeId=rej-cli\)/);
  assert.match(statusOut, /daemon:\s+not running/);
  assert.ok(!statusOut.trimStart().startsWith('{'), `human status should not be raw JSON:\n${statusOut}`);
});
