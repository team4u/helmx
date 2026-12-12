/**
 * End-to-end integration tests for `@helmx/node` without mocking the modules under test:
 * - `NodeEnvRpcServer`: real files, directories, readers, command execution;
 * - Identity persistence: real temp directories, `0600` permissions, token rotation, and cross-nodeId conflict rejection;
 * - `createNodeDaemon`: shared `helpers/fake-hub.ts` (real `http.Server` + `WebSocketServer` + `birpc`) testing
 *   `envExec` / `envReadTextFile`, reconnects, and auth rejection (`4003`);
 * - `runNodeCli`: `status` / service templates (3 platforms) / `--help` / `--json`.
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'vitest';
import { sanitizedHostEnv, useTempDir } from '@helmx/test-kit/node';
import type { EnvExecOutputEvent } from '@helmx/protocol';
import {
  bindIdentityFromJoinToken,
  createNodeDaemon,
  parseJoinToken,
  readNodeIdentity,
} from '../src/daemon/index.js';
import { renderServiceSpec, defaultServiceExec } from '../src/daemon/service.js';
import { startFakeHub, type FakeHub } from './helpers/fake-hub.js';
import {
  openEnvRpcServer,
  runCli as runBaseCli,
  waitFor as baseWaitFor,
} from './helpers/node-cli-helpers.js';

const waitFor = (condition: () => boolean | Promise<boolean>, timeoutMs: number, what: string) =>
  baseWaitFor(condition, timeoutMs, what, 10);

const runCli = (argv: string[], env: NodeJS.ProcessEnv = {}) =>
  runBaseCli(argv, { env: { ...sanitizedHostEnv(), ...env } });

test('@helmx/node runtime dependencies stay minimal and explicit', async () => {
  const packageJsonPath = fileURLToPath(new URL('../package.json', import.meta.url));
  const pkg = JSON.parse(await fs.readFile(packageJsonPath, 'utf8')) as { dependencies?: Record<string, string> };
  assert.deepEqual(
    Object.keys(pkg.dependencies ?? {}).sort(),
    ['@earendil-works/chord', '@earendil-works/pi-durable', '@helmx/env-io', '@helmx/protocol', 'birpc', 'ws'],
    '@helmx/node dependencies must stay limited to @earendil-works/chord, @earendil-works/pi-durable, @helmx/env-io, @helmx/protocol, birpc, and ws',
  );
});

test('env file read/write and directory listing', async (t) => {
  const { dir, server } = openEnvRpcServer(t, 'helmx-node-env-');
  const write = await server.envWriteFile({ path: 'a.txt', content: 'hello helmx' });
  assert.equal(write.ok, true);
  const read = await server.envReadTextFile({ path: 'a.txt' });
  assert.equal(read.ok && read.value, 'hello helmx');

  assert.equal((await server.envAppendFile({ path: 'a.txt', content: '!' })).ok, true);
  const read2 = await server.envReadTextFile({ path: 'a.txt' });
  assert.equal(read2.ok && read2.value, 'hello helmx!');

  const bytes = Buffer.from([0, 1, 2, 255]);
  await server.envWriteFile({ path: 'b.bin', content: bytes.toString('base64'), encoding: 'base64' });
  const bin = await server.envReadBinaryFile({ path: 'b.bin' });
  assert.equal(bin.ok, true);
  assert.deepEqual(bin.ok && Buffer.from(bin.value.base64, 'base64'), bytes);

  await server.envCreateDir({ path: 'sub', recursive: true });
  await server.envWriteFile({ path: 'sub/c.txt', content: 'x' });
  const list = await server.envListDir({ path: '.' });
  assert.equal(list.ok, true);
  assert.deepEqual((list.ok ? list.value : []).map((e) => e.name).sort(), ['a.txt', 'b.bin', 'sub']);

  const missing = await server.envReadTextFile({ path: 'no-such.txt' });
  assert.equal(!missing.ok && missing.error.code, 'not_found');

  const abs = await server.envAbsolutePath({ path: 'a.txt' });
  assert.equal(abs.ok && abs.value, path.join(dir, 'a.txt'));
  assert.equal((await server.envExists({ path: 'a.txt' })).ok, true);
});

test('Text/Binary/Dir Reader lifecycle and dispose cleanup', async (t) => {
  const { dir, server } = openEnvRpcServer(t, 'helmx-node-readers-');
  await fs.writeFile(path.join(dir, 'lines.txt'), 'one\ntwo\nthree\n');
  await fs.writeFile(path.join(dir, 'data.bin'), Buffer.from([0x41, 0x0a, 0x43, 0x44]));
  await fs.mkdir(path.join(dir, 'd'));
  await fs.writeFile(path.join(dir, 'd', 'x'), '1');
  await fs.writeFile(path.join(dir, 'd', 'y'), '2');

  const tr = await server.envOpenTextLineReader({ path: 'lines.txt' });
  assert.equal(tr.ok, true);
  const tid = tr.ok ? tr.value.readerId : '';
  assert.match(tid, /^r\d+$/);
  const l1 = await server.envTextReaderRead({ readerId: tid });
  assert.equal(l1.ok && l1.value?.text, 'one');
  const l2 = await server.envTextReaderRead({ readerId: tid });
  assert.equal(l2.ok && l2.value?.text, 'two');
  const unknown = await server.envTextReaderRead({ readerId: 'r999' });
  assert.equal(!unknown.ok && unknown.error.code, 'not_found');
  await server.envTextReaderClose({ readerId: tid });
  const closed = await server.envTextReaderRead({ readerId: tid });
  assert.equal(!closed.ok && closed.error.code, 'not_found');

  const b = await server.envOpenBinaryReader({ path: 'data.bin' });
  assert.equal(b.ok, true);
  const bid = b.ok ? b.value.readerId : '';
  const chunk = await server.envBinaryReaderRead({ readerId: bid, offset: 1, length: 2 });
  assert.deepEqual(chunk.ok && Buffer.from(chunk.value.base64, 'base64'), Buffer.from([0x0a, 0x43]));
  const info = await server.envBinaryReaderInfo({ readerId: bid });
  assert.equal(info.ok && info.value.size, 4);
  const scan = await server.envBinaryReaderScanLines({ readerId: bid, startLine: 1 });
  assert.equal(scan.ok && scan.value.newlines, 1);
  assert.equal(scan.ok && scan.value.firstLineBytes, 2);

  const d = await server.envOpenDirReader({ path: 'd' });
  assert.equal(d.ok, true);
  const page = await server.envDirReaderNext({ readerId: d.ok ? d.value.readerId : '', maxEntries: 10 });
  assert.equal(page.ok && page.value.entries.length, 2);
  assert.equal(page.ok && page.value.done, true);

  assert.equal(server.getOpenReaderCount(), 2);
  await server.dispose();
  assert.equal(server.getOpenReaderCount(), 0);
  await server.dispose();
});

test('envExec streams output and envAbortExec terminates child process tree immediately', async (t) => {
  const chunks: EnvExecOutputEvent[] = [];
  const { server } = openEnvRpcServer(t, 'helmx-node-exec-', {
    onExecOutput: (event) => chunks.push(event),
    shellEnv: { HELMX_TEST_MARKER: 'from-shell-env' },
  });
  const ok = await server.envExec({
    execId: 'e1',
    command: 'echo hello-from-exec && echo marker=$HELMX_TEST_MARKER 1>&2',
    timeout: 30,
  });
  assert.equal(ok.ok && ok.value.exitCode, 0);
  const text = chunks.map((c) => c.text).join('');
  assert.match(text, /hello-from-exec/);
  assert.match(text, /marker=from-shell-env/);
  assert.ok(chunks.some((c) => c.stream === 'stderr'), 'stderr stream tag is accurate');

  const start = Date.now();
  const slow = server.envExec({ execId: 'e2', command: 'echo READY_E2 && sleep 30', timeout: 60 });
  await waitFor(() => chunks.some((c) => c.execId === 'e2' && c.text.includes('READY_E2')), 5_000, 'e2 child started');
  assert.equal(server.getActiveExecCount(), 1);
  await server.envAbortExec('e2');
  const result = await slow;
  const elapsed = Date.now() - start;
  assert.equal(!result.ok && result.error.code, 'aborted');
  assert.ok(elapsed < 10_000, `abort should take effect immediately (actual ${elapsed}ms)`);

  const long = server.envExec({ execId: 'e3', command: 'echo READY_E3 && sleep 60', timeout: 120 });
  await waitFor(() => chunks.some((c) => c.execId === 'e3' && c.text.includes('READY_E3')), 5_000, 'e3 child started');
  assert.equal(server.getActiveExecCount(), 1);
  await server.dispose();
  const r3 = await long;
  assert.equal(!r3.ok && r3.error.code, 'aborted');
  assert.equal(server.getActiveExecCount(), 0);
});

// ---------------------------------------------------------------------------
// 2. identity persist
// ---------------------------------------------------------------------------

test('parseJoinToken valid and invalid tokens', () => {
  assert.deepEqual(parseJoinToken('node-1:secret'), { nodeId: 'node-1', secret: 'secret' });
  assert.deepEqual(parseJoinToken('abc.def-2:s3cr3t!'), { nodeId: 'abc.def-2', secret: 's3cr3t!' });
  assert.equal(parseJoinToken(''), null);
  assert.equal(parseJoinToken('nosecret'), null);
  assert.equal(parseJoinToken(':secret'), null);
  assert.equal(parseJoinToken('node:'), null);
  assert.equal(parseJoinToken('bad name:secret'), null);
  // Secret containing colons is valid (nodeId is first segment)
  assert.deepEqual(parseJoinToken('n1:a:b'), { nodeId: 'n1', secret: 'a:b' });
});

test('bindIdentityFromJoinToken: initial write 0600, same nodeId rotation, cross-nodeId rejection', async (t) => {
  const dir = useTempDir(t, 'helmx-node-identity-')
  // First-time bind
  const first = await bindIdentityFromJoinToken(dir, 'workstation-1:secret-1', 'http://127.0.0.1:3202');
  assert.equal(first.nodeId, 'workstation-1');
  assert.equal(first.token, 'workstation-1:secret-1');
  const st = await fs.stat(path.join(dir, 'node.json'));
  // Skip 0600 mode check on Windows (NTFS uses ACLs instead of POSIX modes).
  if (process.platform !== 'win32') {
    assert.equal(st.mode & 0o777, 0o600, 'node.json mode should be 0600');
  }

  // Rotate token for same nodeId
  const rotated = await bindIdentityFromJoinToken(dir, 'workstation-1:secret-2', 'http://127.0.0.2:3202');
  assert.equal(rotated.token, 'workstation-1:secret-2');
  const reread = await readNodeIdentity(dir);
  assert.equal(reread?.token, 'workstation-1:secret-2');
  assert.equal(reread?.hubUrl, 'http://127.0.0.2:3202');

  // Cross-nodeId rebind explicitly rejected
  await assert.rejects(
    bindIdentityFromJoinToken(dir, 'other-node:secret', 'http://x'),
    /already bound to node workstation-1.*refusing to rebind/,
  );

  // Invalid token format
  await assert.rejects(bindIdentityFromJoinToken(dir, 'not-a-join-token', 'http://x'), /invalid JOIN token format/);

  // Corrupt node.json explicitly throws instead of silently treating as unbound
  await fs.writeFile(path.join(dir, 'node.json'), '{broken json', 'utf8');
  await assert.rejects(readNodeIdentity(dir), /corrupt/);
});

// ---------------------------------------------------------------------------
// 3. createNodeDaemon: real WS Hub simulation
// ---------------------------------------------------------------------------

/**
 * Daemon suite Hub: registers pass only with `expectedToken` (unless `reject` forces `4003` for everyone),
 * `heartbeatMs` is honored by the daemon, and env output is forwarded to `execOutputs`.
 * `port` reuse supports Hub restarts in reconnect tests.
 */
async function openHubFixture(
  t: TestContext,
  options: { expectedToken: string; heartbeatMs?: number; reject?: boolean; execOutputs: EnvExecOutputEvent[]; port?: number },
): Promise<FakeHub> {
  const hub = await startFakeHub({
    port: options.port,
    local: {
      register: (input) =>
        options.reject || input.token !== options.expectedToken
          ? { ok: false, heartbeatMs: 0, reason: 'invalid token' }
          : { ok: true, heartbeatMs: options.heartbeatMs ?? 15_000 },
      heartbeat: () => true,
      onEnvExecOutput: (event) => options.execOutputs.push(event),
    },
  });
  t.onTestFinished(() => hub.close());
  return hub;
}

test('createNodeDaemon: register + heartbeat + reverse envExec/envReadTextFile', async (t) => {
  const dir = useTempDir(t, 'helmx-node-daemon-');
  const execOutputs: EnvExecOutputEvent[] = [];
  const token = 'work-a:secret-a';
  const hub = await openHubFixture(t, { expectedToken: token, heartbeatMs: 40, execOutputs });
  const daemon = await createNodeDaemon({ hubUrl: hub.url, identity: { nodeId: 'work-a', token }, dataDir: dir });
  t.onTestFinished(() => daemon.close());

  assert.equal(await daemon.waitUntilRegistered(10_000), true, 'should finish registration');
  assert.equal(hub.registrations.length, 1);
  assert.equal(hub.registrations[0]?.nodeId, 'work-a');
  assert.equal(hub.registrations[0]?.token, token);
  assert.equal(typeof hub.registrations[0]?.hostname, 'string');
  assert.equal(hub.registrations[0]?.platform, process.platform);
  assert.equal(hub.registrations[0]?.hubUrl, hub.url);

  await waitFor(() => hub.heartbeats.length >= 1, 10_000, 'at least one heartbeat');

  const rpc = hub.nodeRpc();
  assert.ok(rpc !== undefined, 'Hub side should hold node RPC proxy');
  assert.equal((await rpc!.envWriteFile({ path: 'from-hub.txt', content: 'via-ws' })).ok, true);
  const read = await rpc!.envReadTextFile({ path: 'from-hub.txt' });
  assert.equal(read.ok && read.value, 'via-ws');
  assert.equal(await fs.readFile(path.join(dir, 'from-hub.txt'), 'utf8'), 'via-ws');

  execOutputs.length = 0;
  const exec = await rpc!.envExec({ execId: 'hub-e1', command: 'echo via-hub-exec', timeout: 30 });
  assert.equal(exec.ok && exec.value.exitCode, 0);
  await waitFor(() => execOutputs.map((e) => e.text).join('').includes('via-hub-exec'), 10_000, 'reverse envExec output delivery');
});

test('createNodeDaemon: disconnect disposes old generation and reconnects cleanly', async (t) => {
  const dir = useTempDir(t, 'helmx-node-daemon-reconnect-');
  const execOutputs: EnvExecOutputEvent[] = [];
  const token = 'work-b:secret-b';
  const hub = await openHubFixture(t, { expectedToken: token, heartbeatMs: 15_000, execOutputs });
  const daemon = await createNodeDaemon({
    hubUrl: hub.url,
    identity: { nodeId: 'work-b', token },
    dataDir: dir,
    reconnectBaseDelayMs: 40,
    reconnectMaxDelayMs: 200,
  });
  t.onTestFinished(() => daemon.close());

  assert.equal(await daemon.waitUntilRegistered(10_000), true);
  assert.equal(hub.registrations.length, 1);
  const port = Number(new URL(hub.url).port);

  await hub.close();
  await waitFor(() => !daemon.isConnected(), 5_000, 'daemon observes disconnect');

  const hub2 = await openHubFixture(t, { expectedToken: token, heartbeatMs: 15_000, execOutputs, port });
  await waitFor(() => hub2.registrations.length === 1 && daemon.isConnected(), 15_000, 're-register after backoff reconnect');
  assert.equal(hub2.registrations[0]?.nodeId, 'work-b');
  const r = await hub2.nodeRpc()!.envExec({ execId: 'after-reconnect', command: 'echo back', timeout: 30 });
  assert.equal(r.ok && r.value.exitCode, 0);
});

test('createNodeDaemon: auth rejection (4003) does not report connected', async (t) => {
  const dir = useTempDir(t, 'helmx-node-daemon-auth-');
  const hub = await openHubFixture(t, { expectedToken: 'right:secret', reject: true, execOutputs: [] });
  const daemon = await createNodeDaemon({
    hubUrl: hub.url,
    identity: { nodeId: 'work-c', token: 'work-c:wrong' },
    dataDir: dir,
    reconnectBaseDelayMs: 50,
    reconnectMaxDelayMs: 200,
  });
  t.onTestFinished(() => daemon.close());

  assert.equal(await daemon.waitUntilRegistered(1_000), false, 'rejected registration must not report connected');
  assert.equal(daemon.isConnected(), false);
  assert.ok(hub.registrations.length >= 1, 'register attempt should reach Hub');
});

test('runNodeCli --help, unknown command/option, and error envelope', async (t) => {
  const help = await runCli(['--help']);
  assert.equal(help.code, 0);
  for (const pat of [/helmx-node/, /connect/, /service install/]) assert.match(help.out, pat);

  for (const [args, pat] of [
    [['bogus-command'], /unknown command/],
    [['status', '--no-such-flag'], /unknown option/],
  ] as const) {
    const res = await runCli([...args]);
    assert.equal(res.code, 1);
    assert.match(res.err, pat);
  }

  for (const [args, pat, checkCode] of [
    [['status', '--no-such-flag', '--json'], /unknown option/, true],
    [['status', 'extra', '--json'], /positional argument/, false],
    [['stop', '--token', 'x:y', '--json'], /does not support/, false],
    [['status', '-x', '--json'], /unknown option/, false],
    [['service', 'bogus', '--json'], /install\|uninstall\|status/, false],
    [['upgrade', '--force=bogus', '--json'], /--force requires true\/false/, true],
    [['upgrade', '--check=true', '--force', '--json'], /mutually exclusive/, true],
    [['status', '--help=false', '--json'], /--help does not take a value/, true],
  ] as const) {
    const res = await runCli([...args]);
    assert.equal(res.code, 1);
    const envelope = JSON.parse(res.err) as { error: { code: string; message: string } };
    if (checkCode) assert.equal(envelope.error.code, 'usage_error');
    assert.match(envelope.error.message, pat);
  }

  const dir = useTempDir(t, 'helmx-node-cli-bool-');
  const checkFalse = await runCli(['upgrade', '--check=false', '--force', '--data-dir', dir, '--json']);
  assert.equal(checkFalse.code, 1);
  const checkFalseErr = JSON.parse(checkFalse.err).error as { code: string; message: string };
  assert.notEqual(checkFalseErr.code, 'usage_error');
  assert.doesNotMatch(checkFalseErr.message, /mutually exclusive/);
  assert.ok(
    checkFalseErr.code === 'source_mode' || checkFalseErr.code === 'not_running',
    `expected offline non-usage error (source_mode|not_running), got ${checkFalseErr.code}: ${checkFalseErr.message}`,
  );
});

test('runNodeCli status --json: unbound/bound/stale pid and zero secret leakage', async (t) => {
  const dir = useTempDir(t, 'helmx-node-cli-status-')
  // Unbound
  const none = await runCli(['status', '--data-dir', dir, '--json']);
  assert.equal(none.code, 0);
  const nonePayload = JSON.parse(none.out) as { bound: boolean; dataDir: string; pid: number | null; pidAlive: boolean };
  assert.equal(nonePayload.bound, false);
  assert.equal(nonePayload.pid, null);
  assert.equal(nonePayload.pidAlive, false);

  // Bound + PID points to live process with unreachable control channel: pidAlive true + state unknown + explicit diagnostic
  await bindIdentityFromJoinToken(dir, 'cli-node:tok', 'http://127.0.0.1:3202');
  await fs.writeFile(
    path.join(dir, 'node.pid'),
    JSON.stringify({ pid: process.pid, instanceId: 'c'.repeat(32), endpoint: path.join(dir, 'no.sock') }) + '\n',
    'utf8',
  );
  const bound = await runCli(['status', '--data-dir', dir, '--json']);
  assert.equal(bound.code, 0);
  const payload = JSON.parse(bound.out) as {
    bound: boolean;
    nodeId: string;
    hubUrl: string;
    pid: number;
    pidAlive: boolean;
    state: string;
    detail: string;
  };
  assert.equal(payload.bound, true);
  assert.equal(payload.nodeId, 'cli-node');
  assert.equal(payload.hubUrl, 'http://127.0.0.1:3202');
  assert.equal(payload.pid, process.pid);
  assert.equal(payload.pidAlive, true);
  assert.equal(payload.state, 'unknown');
  assert.match(payload.detail, /control channel unreachable/);
  // Never output secret fields (no tokenPreview / token)
  assert.equal('tokenPreview' in payload, false);
  assert.equal(JSON.stringify(payload).includes('cli-node:tok'), false);

  // Stale PID (dead process): pidAlive false + pidStale marker, still reports status cleanly
  await fs.writeFile(
    path.join(dir, 'node.pid'),
    JSON.stringify({ pid: 999999999, instanceId: 'd'.repeat(32), endpoint: path.join(dir, 'no.sock') }) + '\n',
    'utf8',
  );
  const dead = await runCli(['status', '--data-dir', dir, '--json']);
  assert.equal(dead.code, 0);
  const deadPayload = JSON.parse(dead.out) as { pidAlive: boolean; pidStale?: boolean };
  assert.equal(deadPayload.pidAlive, false);
  assert.equal(deadPayload.pidStale, true);
});

test('runNodeCli stop: explicit error without pid, cleans stale pid, rejects corrupt pid file', async (t) => {
  const dir = useTempDir(t, 'helmx-node-cli-stop-')
  // Missing pid file: fails explicitly instead of reporting silent success
  const none = await runCli(['stop', '--data-dir', dir, '--json']);
  assert.equal(none.code, 1);
  assert.match(JSON.parse(none.err).error.message, /pid file not found/);

  // Legacy plain-numeric pid file cannot verify identity -> fails as invalid/corrupt without silent cleanup
  await fs.writeFile(path.join(dir, 'node.pid'), '999999998\n', 'utf8');
  const legacy = await runCli(['stop', '--data-dir', dir, '--json']);
  assert.equal(legacy.code, 1);
  assert.match(JSON.parse(legacy.err).error.message, /invalid|corrupt/);

  // Valid structure with dead pid: stale, cleans up pid file
  await fs.writeFile(
    path.join(dir, 'node.pid'),
    JSON.stringify({ pid: 999999998, instanceId: 'e'.repeat(32), endpoint: path.join(dir, 'no.sock') }) + '\n',
    'utf8',
  );
  const dead = await runCli(['stop', '--data-dir', dir, '--json']);
  assert.equal(dead.code, 0);
  assert.equal(JSON.parse(dead.out).outcome, 'stale');
  assert.equal(existsSync(path.join(dir, 'node.pid')), false, 'pid file should be removed');

  await fs.writeFile(path.join(dir, 'node.pid'), '{broken', 'utf8');
  const broken = await runCli(['stop', '--data-dir', dir, '--json']);
  assert.equal(broken.code, 1);
  assert.match(JSON.parse(broken.err).error.message, /corrupt/);
  assert.equal(existsSync(path.join(dir, 'node.pid')), true, 'corrupt pid file must not be silently removed');
});

test('service template rendering: darwin/linux/win32 (spaces, Unicode paths, special character escaping)', () => {
  const dataDir = '/opt/helmx data';
  const cliEntry = '/opt/hélm node/dist/cli.js';

  const darwin = renderServiceSpec({ platform: 'darwin', nodePath: '/usr/local/bin/node', cliEntryPath: cliEntry, dataDir, hubUrl: 'http://hub:3202' });
  assert.equal(darwin.platform, 'darwin');
  assert.match(darwin.content, /ai\.helmx\.node/);
  assert.match(darwin.content, /RunAtLoad/);
  assert.match(darwin.content, /KeepAlive/);
  assert.match(darwin.content, /\/usr\/local\/bin\/node/);
  assert.match(darwin.content, /http:\/\/hub:3202/);
  assert.equal(darwin.installCmd[0], 'launchctl');
  assert.equal(darwin.uninstallCmd[0], 'launchctl');
  // plist XML escaping preserves spaces while escaping <>&"'
  assert.ok(darwin.content.includes('/opt/helmx data'));

  const linux = renderServiceSpec({ platform: 'linux', nodePath: '/usr/bin/node', cliEntryPath: cliEntry, dataDir });
  assert.equal(linux.platform, 'linux');
  assert.match(linux.content, /\[Unit\]/);
  assert.ok(linux.configPath.endsWith('helmx-node.service'));
  assert.ok(linux.targetPath?.endsWith('helmx-node.service'));
  assert.match(linux.content, /ExecStart=/);
  assert.match(linux.content, /WantedBy=default\.target/);
  assert.equal(linux.installCmd[0], 'systemctl');
  assert.equal(linux.installCmd[1], '--user');
  // systemd quote escaping: paths with spaces wrapped in double quotes; inner quotes/backslashes doubled
  const execLine = linux.content.split('\n').find((l) => l.startsWith('ExecStart='))!;
  assert.ok(execLine.includes('"/opt/hélm node/dist/cli.js"'), `ExecStart should quote space-containing path: ${execLine}`);
  assert.ok(!execLine.includes('\r'), 'ExecStart must not be split by control characters');
  // % and $ variables are not expanded by systemd: paths containing %/$ are quoted and escaped
  const tricky = renderServiceSpec({
    platform: 'linux',
    nodePath: '/usr/bin/node',
    cliEntryPath: '/opt/helmx %n $MAIN/dist/cli.js',
    dataDir: '/opt/data%-dir',
  });
  const trickyLine = tricky.content.split('\n').find((l) => l.startsWith('ExecStart='))!;
  assert.ok(trickyLine.includes('"/opt/helmx %%n $$MAIN/dist/cli.js"'), `%/$ must be escaped literally: ${trickyLine}`);
  assert.ok(trickyLine.includes('"/opt/data%%-dir"'), `% specifier must be escaped literally: ${trickyLine}`);
  // Inner double quotes and backslashes escaped cleanly
  const quoted = renderServiceSpec({
    platform: 'linux',
    nodePath: '/usr/bin/node',
    cliEntryPath: '/opt/we"ird\\path/cli.js',
    dataDir: '/opt/d',
  });
  const quotedLine = quoted.content.split('\n').find((l) => l.startsWith('ExecStart='))!;
  assert.ok(quotedLine.includes('\\"') && quotedLine.includes('\\\\'), `inner quotes/backslashes must be escaped: ${quotedLine}`);

  const win = renderServiceSpec({ platform: 'win32', nodePath: 'C:\\node\\node.exe', cliEntryPath: 'C:\\helmx\\cli.js', dataDir });
  assert.equal(win.platform, 'win32');
  assert.match(win.configPath, /HelmxNode\.xml$/);
  assert.deepEqual(win.installCmd, ['schtasks', '/Create', '/F', '/TN', 'HelmxNode', '/XML', win.targetPath]);
  assert.match(win.content, /<Task version="1\.2"/);
  assert.ok(win.content.includes('&quot;/opt/helmx data&quot;'), 'task arguments are quoted literally inside XML');
  assert.deepEqual(win.uninstallCmd, ['schtasks', '/Delete', '/F', '/TN', 'HelmxNode']);
  // Valid XML escaping: after stripping declaration/comments/tags/entities, no unescaped special chars remain
  const xmlText = win.content
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<\/[a-zA-Z][^>]*>/g, '')
    .replace(/<[a-zA-Z][^>]*>/g, '')
    .replace(/&(lt|gt|amp|apos|quot);/g, '');
  assert.ok(!/[<>&]/.test(xmlText), `XML text must have no unescaped special chars: ${JSON.stringify(xmlText)}`);
  assert.ok(win.content.includes('/opt/helmx data'));

  // Unsupported platform throws explicitly instead of defaulting to Linux
  assert.throws(() => renderServiceSpec({ platform: 'freebsd', cliEntryPath: cliEntry, dataDir }), /unsupported platform/);
});

test('runNodeCli service status (mocked execCommand without side effects)', async (t) => {
  const dir = useTempDir(t, 'helmx-node-cli-service-');
  const statusNone = await runCli(['service', 'status', '--data-dir', dir, '--json']);
  assert.equal(statusNone.code, 0);
  assert.equal(JSON.parse(statusNone.out).installed, false);
  assert.equal(typeof defaultServiceExec.run, 'function');
});

test('runNodeCli connect --once --json registers once with real Hub and exits', async (t) => {
  const dir = useTempDir(t, 'helmx-node-cli-connect-');
  const hub = await openHubFixture(t, { expectedToken: 'cli-1:sec', heartbeatMs: 15_000, execOutputs: [] });
  const r = await runCli(['connect', hub.url, '--token', 'cli-1:sec', '--data-dir', dir, '--once', '--json']);
  assert.equal(r.code, 0, r.err);
  const payload = JSON.parse(r.out) as { ok: boolean; nodeId: string; hubUrl: string; registered: boolean };
  assert.equal(payload.ok, true);
  assert.equal(payload.nodeId, 'cli-1');
  assert.equal(payload.registered, true);
  const st = await fs.stat(path.join(dir, 'node.json'));
  if (process.platform !== 'win32') assert.equal(st.mode & 0o777, 0o600);
  assert.equal(hub.registrations.length, 1);
  assert.equal(r.out.trim().startsWith('{'), true);
});

test('runNodeCli start errors without identity and reports state=registered when Hub is reachable', async (t) => {
  const dir = useTempDir(t, 'helmx-node-cli-start-');
  const noIdentity = await runCli(['start', '-d', '--data-dir', dir, '--json']);
  assert.equal(noIdentity.code, 1);
  assert.match(JSON.parse(noIdentity.err).error.message, /node identity not found|connect/);

  const hub = await openHubFixture(t, { expectedToken: 'start-1:s', heartbeatMs: 15_000, execOutputs: [] });
  await bindIdentityFromJoinToken(dir, 'start-1:s', hub.url);
  const withIdentity = await runCli(['start', '-d', '--data-dir', dir, '--json']);
  assert.equal(withIdentity.code, 0, withIdentity.err);
  const payload = JSON.parse(withIdentity.out) as { ok: boolean; pid: number; state: string };
  assert.equal(payload.ok, true);
  assert.ok(payload.pid > 0);
  assert.equal(payload.state, 'registered');
  await waitFor(() => hub.registrations.length === 1, 10_000, 'daemon registered with hub');
  const pidRaw = JSON.parse(await fs.readFile(path.join(dir, 'node.pid'), 'utf8')) as {
    pid: number;
    instanceId: string;
    endpoint: string;
  };
  assert.equal(pidRaw.pid, payload.pid);
  const stop = await runCli(['stop', '--data-dir', dir, '--json']);
  assert.equal(stop.code, 0);
  assert.equal(JSON.parse(stop.out).stopped, true);
});
