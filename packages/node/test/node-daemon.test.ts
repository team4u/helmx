import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';
import { useTempDir } from '@helmx/test-kit/node';
import type { EnvExecOutputEvent } from '@helmx/protocol';
import { bindIdentityFromJoinToken, createNodeDaemon, parseJoinToken, readNodeIdentity } from '../src/daemon/index.js';
import { defaultServiceExec, getNodeServiceStatus, renderServiceSpec } from '../src/daemon/service.js';
import {
  assertRpcErr,
  cliFail,
  cliOk,
  openEnvRpcServer,
  openTokenHub,
  runCli,
  waitFor as baseWaitFor,
  writePidFile,
} from './helpers/node-cli-helpers.js';

const waitFor = (cond: () => boolean | Promise<boolean>, timeoutMs: number, what: string) =>
  baseWaitFor(cond, timeoutMs, what, 10);

test('@helmx/node runtime dependencies stay minimal and explicit', async () => {
  const pkg = JSON.parse(await fs.readFile(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')) as { dependencies?: Record<string, string> };
  assert.deepEqual(
    Object.keys(pkg.dependencies ?? {}).sort(),
    ['@earendil-works/chord', '@earendil-works/pi-durable', '@helmx/env-io', '@helmx/protocol', 'birpc', 'ws'],
  );
});

test('env file read/write, directory listing, and Text/Binary/Dir reader lifecycle', async (t) => {
  const { dir, server } = openEnvRpcServer(t, 'helmx-node-env-');
  assert.equal((await server.envWriteFile({ path: 'a.txt', content: 'hello helmx' })).ok, true);
  assert.equal((await server.envReadTextFile({ path: 'a.txt' }) as { ok: true; value: string }).value, 'hello helmx');
  assert.equal((await server.envAppendFile({ path: 'a.txt', content: '!' })).ok, true);
  assert.equal((await server.envReadTextFile({ path: 'a.txt' }) as { ok: true; value: string }).value, 'hello helmx!');

  const bytes = Buffer.from([0, 1, 2, 255]);
  await server.envWriteFile({ path: 'b.bin', content: bytes.toString('base64'), encoding: 'base64' });
  const bin = await server.envReadBinaryFile({ path: 'b.bin' });
  assert.deepEqual(bin.ok && Buffer.from(bin.value.base64, 'base64'), bytes);

  await server.envCreateDir({ path: 'sub', recursive: true });
  await server.envWriteFile({ path: 'sub/c.txt', content: 'x' });
  const list = await server.envListDir({ path: '.' });
  assert.deepEqual((list.ok ? list.value : []).map((e) => e.name).sort(), ['a.txt', 'b.bin', 'sub']);
  assertRpcErr(await server.envReadTextFile({ path: 'no-such.txt' }), 'not_found');
  assert.deepEqual(await server.envAbsolutePath({ path: 'a.txt' }), { ok: true, value: path.join(dir, 'a.txt') });
  assert.equal((await server.envExists({ path: 'a.txt' })).ok, true);

  await fs.writeFile(path.join(dir, 'lines.txt'), 'one\ntwo\nthree\n');
  await fs.writeFile(path.join(dir, 'data.bin'), Buffer.from([0x41, 0x0a, 0x43, 0x44]));
  await fs.mkdir(path.join(dir, 'd'));
  await fs.writeFile(path.join(dir, 'd', 'x'), '1');
  await fs.writeFile(path.join(dir, 'd', 'y'), '2');

  const tr = await server.envOpenTextLineReader({ path: 'lines.txt' });
  assert.ok(tr.ok && /^r\d+$/.test(tr.value.readerId));
  const tid = tr.value.readerId;
  assert.equal((await server.envTextReaderRead({ readerId: tid }) as { ok: true; value?: { text: string } }).value?.text, 'one');
  assert.equal((await server.envTextReaderRead({ readerId: tid }) as { ok: true; value?: { text: string } }).value?.text, 'two');
  assertRpcErr(await server.envTextReaderRead({ readerId: 'r999' }), 'not_found');
  await server.envTextReaderClose({ readerId: tid });
  assertRpcErr(await server.envTextReaderRead({ readerId: tid }), 'not_found');

  const b = await server.envOpenBinaryReader({ path: 'data.bin' });
  assert.ok(b.ok);
  const bid = b.value.readerId;
  const chunk = await server.envBinaryReaderRead({ readerId: bid, offset: 1, length: 2 });
  assert.deepEqual(chunk.ok && Buffer.from(chunk.value.base64, 'base64'), Buffer.from([0x0a, 0x43]));
  assert.equal((await server.envBinaryReaderInfo({ readerId: bid }) as { ok: true; value: { size: number } }).value.size, 4);
  const scan = await server.envBinaryReaderScanLines({ readerId: bid, startLine: 1 });
  assert.deepEqual(scan.ok && [scan.value.newlines, scan.value.firstLineBytes], [1, 2]);

  const d = await server.envOpenDirReader({ path: 'd' });
  assert.ok(d.ok);
  const page = await server.envDirReaderNext({ readerId: d.value.readerId, maxEntries: 10 });
  assert.deepEqual(page.ok && [page.value.entries.length, page.value.done], [2, true]);

  assert.equal(server.getOpenReaderCount(), 2);
  await server.dispose();
  assert.equal(server.getOpenReaderCount(), 0);
  await server.dispose();
});

test('envExec streams output and envAbortExec / dispose terminate child process tree immediately', async (t) => {
  const chunks: EnvExecOutputEvent[] = [];
  const { server } = openEnvRpcServer(t, 'helmx-node-exec-', { onExecOutput: (e) => chunks.push(e), shellEnv: { HELMX_TEST_MARKER: 'from-shell-env' } });
  const ok = await server.envExec({ execId: 'e1', command: 'echo hello-from-exec && echo marker=$HELMX_TEST_MARKER 1>&2', timeout: 30 });
  assert.equal(ok.ok && ok.value.exitCode, 0);
  const text = chunks.map((c) => c.text).join('');
  assert.ok(/hello-from-exec/.test(text) && /marker=from-shell-env/.test(text) && chunks.some((c) => c.stream === 'stderr'));

  const start = Date.now();
  const slow = server.envExec({ execId: 'e2', command: 'echo READY_E2 && sleep 30', timeout: 60 });
  await waitFor(() => chunks.some((c) => c.execId === 'e2' && c.text.includes('READY_E2')), 5_000, 'e2 started');
  assert.equal(server.getActiveExecCount(), 1);
  await server.envAbortExec('e2');
  assertRpcErr(await slow, 'aborted');
  assert.ok(Date.now() - start < 10_000);

  const long = server.envExec({ execId: 'e3', command: 'echo READY_E3 && sleep 60', timeout: 120 });
  await waitFor(() => chunks.some((c) => c.execId === 'e3' && c.text.includes('READY_E3')), 5_000, 'e3 started');
  assert.equal(server.getActiveExecCount(), 1);
  await server.dispose();
  assertRpcErr(await long, 'aborted');
  assert.equal(server.getActiveExecCount(), 0);
});

test('parseJoinToken and bindIdentityFromJoinToken: parsing, 0600 write, rotation, cross-nodeId rejection, corrupt read', async (t) => {
  for (const [token, expected] of [
    ['node-1:secret', { nodeId: 'node-1', secret: 'secret' }], ['abc.def-2:s3cr3t!', { nodeId: 'abc.def-2', secret: 's3cr3t!' }],
    ['n1:a:b', { nodeId: 'n1', secret: 'a:b' }], ['', null], ['nosecret', null], [':secret', null], ['node:', null], ['bad name:secret', null],
  ] as const) assert.deepEqual(parseJoinToken(token), expected);

  const dir = useTempDir(t, 'helmx-node-identity-');
  const first = await bindIdentityFromJoinToken(dir, 'workstation-1:secret-1', 'http://127.0.0.1:3202');
  assert.deepEqual([first.nodeId, first.token], ['workstation-1', 'workstation-1:secret-1']);
  if (process.platform !== 'win32') assert.equal((await fs.stat(path.join(dir, 'node.json'))).mode & 0o777, 0o600);

  const rotated = await bindIdentityFromJoinToken(dir, 'workstation-1:secret-2', 'http://127.0.0.2:3202');
  const reread = await readNodeIdentity(dir);
  assert.deepEqual([rotated.token, reread?.token, reread?.hubUrl], ['workstation-1:secret-2', 'workstation-1:secret-2', 'http://127.0.0.2:3202']);

  await assert.rejects(bindIdentityFromJoinToken(dir, 'other-node:secret', 'http://x'), /already bound to node workstation-1.*refusing to rebind/);
  await assert.rejects(bindIdentityFromJoinToken(dir, 'not-a-join-token', 'http://x'), /invalid JOIN token format/);
  await fs.writeFile(path.join(dir, 'node.json'), '{broken json', 'utf8');
  await assert.rejects(readNodeIdentity(dir), /corrupt/);
});

test('createNodeDaemon: register + heartbeat + reverse RPC, reconnect, and auth rejection (4003)', async (t) => {
  const dir = useTempDir(t, 'helmx-node-daemon-');
  const hub = await openTokenHub(t, { expectedToken: 'work-a:secret-a', heartbeatMs: 40 });
  const daemon = await createNodeDaemon({ hubUrl: hub.url, identity: { nodeId: 'work-a', token: 'work-a:secret-a' }, dataDir: dir });
  t.onTestFinished(() => daemon.close());

  assert.equal(await daemon.waitUntilRegistered(10_000), true);
  const reg = hub.registrations[0]!;
  assert.deepEqual([hub.registrations.length, reg.nodeId, reg.token, reg.platform, reg.hubUrl, typeof reg.hostname], [1, 'work-a', 'work-a:secret-a', process.platform, hub.url, 'string']);
  await waitFor(() => hub.heartbeats.length >= 1, 10_000, 'heartbeat');

  const rpc = hub.nodeRpc()!;
  assert.equal((await rpc.envWriteFile({ path: 'from-hub.txt', content: 'via-ws' })).ok, true);
  assert.equal((await rpc.envReadTextFile({ path: 'from-hub.txt' }) as { ok: true; value: string }).value, 'via-ws');
  assert.equal(await fs.readFile(path.join(dir, 'from-hub.txt'), 'utf8'), 'via-ws');
  hub.execOutputs.length = 0;
  const exec = await rpc.envExec({ execId: 'hub-e1', command: 'echo via-hub-exec', timeout: 30 });
  assert.equal(exec.ok && exec.value.exitCode, 0);
  await waitFor(() => hub.execOutputs.map((e) => e.text).join('').includes('via-hub-exec'), 10_000, 'reverse exec output');

  const dirR = useTempDir(t, 'helmx-node-daemon-reconnect-');
  const hubR = await openTokenHub(t, { expectedToken: 'work-b:secret-b', heartbeatMs: 15_000 });
  const dR = await createNodeDaemon({ hubUrl: hubR.url, identity: { nodeId: 'work-b', token: 'work-b:secret-b' }, dataDir: dirR, reconnectBaseDelayMs: 40, reconnectMaxDelayMs: 200 });
  t.onTestFinished(() => dR.close());
  assert.equal(await dR.waitUntilRegistered(10_000), true);
  const port = hubR.port;
  await hubR.close();
  await waitFor(() => !dR.isConnected(), 5_000, 'observes disconnect');
  const hubR2 = await openTokenHub(t, { expectedToken: 'work-b:secret-b', heartbeatMs: 15_000, port });
  await waitFor(() => hubR2.registrations.length === 1 && dR.isConnected(), 15_000, 're-register');
  assert.equal(hubR2.registrations[0]?.nodeId, 'work-b');
  const execAfter = await hubR2.nodeRpc()!.envExec({ execId: 'after-reconnect', command: 'echo back', timeout: 30 });
  assert.equal(execAfter.ok && execAfter.value.exitCode, 0);

  const dirAuth = useTempDir(t, 'helmx-node-daemon-auth-');
  const hubAuth = await openTokenHub(t, { expectedToken: 'right:secret', reject: true });
  const dAuth = await createNodeDaemon({ hubUrl: hubAuth.url, identity: { nodeId: 'work-c', token: 'work-c:wrong' }, dataDir: dirAuth, reconnectBaseDelayMs: 50, reconnectMaxDelayMs: 200 });
  t.onTestFinished(() => dAuth.close());
  assert.deepEqual([await dAuth.waitUntilRegistered(1_000), dAuth.isConnected(), hubAuth.registrations.length >= 1], [false, false, true]);
});

test('runNodeCli --help, argument/flag validation, status/stop/connect --once contracts', async (t) => {
  const help = await runCli(['--help']);
  assert.equal(help.code, 0);
  for (const pat of [/helmx-node/, /connect/, /service install/]) assert.match(help.out, pat);
  for (const [args, pat] of [[['bogus-command'], /unknown command/], [['status', '--no-such-flag'], /unknown option/]] as const) {
    const r = await runCli([...args]);
    assert.equal(r.code, 1);
    assert.match(r.err, pat);
  }
  for (const [args, pat, checkCode] of [
    [['status', '--no-such-flag', '--json'], /unknown option/, true], [['status', 'extra', '--json'], /positional argument/, false],
    [['stop', '--token', 'x:y', '--json'], /does not support/, false], [['status', '-x', '--json'], /unknown option/, false],
    [['service', 'bogus', '--json'], /install\|uninstall\|status/, false], [['upgrade', '--force=bogus', '--json'], /--force requires true\/false/, true],
    [['upgrade', '--check=true', '--force', '--json'], /mutually exclusive/, true], [['status', '--help=false', '--json'], /--help does not take a value/, true],
  ] as const) {
    const e = await cliFail([...args]);
    if (checkCode) assert.equal(e.code, 'usage_error');
    assert.match(e.message, pat);
  }

  const dir = useTempDir(t, 'helmx-node-cli-');
  const cf = await cliFail(['upgrade', '--check=false', '--force', '--data-dir', dir, '--json']);
  assert.notEqual(cf.code, 'usage_error');
  assert.doesNotMatch(cf.message, /mutually exclusive/);
  assert.ok(cf.code === 'source_mode' || cf.code === 'not_running');

  const none = await cliOk<{ bound: boolean; pid: number | null; pidAlive: boolean }>(['status', '--data-dir', dir, '--json']);
  assert.deepEqual([none.bound, none.pid, none.pidAlive], [false, null, false]);
  assert.match((await cliFail(['stop', '--data-dir', dir, '--json'])).message, /pid file not found/);
  assert.match((await cliFail(['start', '-d', '--data-dir', dir, '--json'])).message, /node identity not found|connect/);

  await bindIdentityFromJoinToken(dir, 'cli-node:tok', 'http://127.0.0.1:3202');
  await writePidFile(dir, { pid: process.pid, instanceId: 'c'.repeat(32), endpoint: path.join(dir, 'no.sock') });
  const bound = await cliOk<Record<string, unknown>>(['status', '--data-dir', dir, '--json']);
  assert.deepEqual([bound.bound, bound.nodeId, bound.hubUrl, bound.pid, bound.pidAlive, bound.state, 'tokenPreview' in bound, JSON.stringify(bound).includes('cli-node:tok')], [true, 'cli-node', 'http://127.0.0.1:3202', process.pid, true, 'unknown', false, false]);
  assert.match(String(bound.detail), /control channel unreachable/);

  await writePidFile(dir, { pid: 999999999, instanceId: 'd'.repeat(32), endpoint: path.join(dir, 'no.sock') });
  const dead = await cliOk<{ pidAlive: boolean; pidStale?: boolean }>(['status', '--data-dir', dir, '--json']);
  assert.deepEqual([dead.pidAlive, dead.pidStale], [false, true]);

  const dirConn = useTempDir(t, 'helmx-node-cli-connect-');
  const hub = await openTokenHub(t, { expectedToken: 'cli-1:sec', heartbeatMs: 15_000 });
  const conn = await runCli(['connect', hub.url, '--token', 'cli-1:sec', '--data-dir', dirConn, '--once', '--json']);
  assert.equal(conn.code, 0, conn.err);
  assert.equal(conn.out.trim().startsWith('{'), true);
  const cp = JSON.parse(conn.out) as { ok: boolean; nodeId: string; registered: boolean };
  assert.deepEqual([cp.ok, cp.nodeId, cp.registered, hub.registrations.length], [true, 'cli-1', true, 1]);
  if (process.platform !== 'win32') assert.equal((await fs.stat(path.join(dirConn, 'node.json'))).mode & 0o777, 0o600);
});

test('service template rendering & platform status queries: darwin/linux/win32 escaping, XML, localized status, launchctl PID', async (t) => {
  const dataDir = '/opt/helmx data', cliEntry = '/opt/hélm node/dist/cli.js';
  const darwin = renderServiceSpec({ platform: 'darwin', nodePath: '/usr/local/bin/node', cliEntryPath: cliEntry, dataDir, hubUrl: 'http://hub:3202' });
  for (const pat of [/ai\.helmx\.node/, /RunAtLoad/, /KeepAlive/, /\/usr\/local\/bin\/node/, /http:\/\/hub:3202/]) assert.match(darwin.content, pat);
  assert.deepEqual([darwin.platform, darwin.installCmd[0], darwin.uninstallCmd[0], darwin.content.includes(dataDir)], ['darwin', 'launchctl', 'launchctl', true]);

  const linux = renderServiceSpec({ platform: 'linux', nodePath: '/usr/bin/node', cliEntryPath: cliEntry, dataDir });
  assert.ok(linux.configPath.endsWith('helmx-node.service') && linux.targetPath?.endsWith('helmx-node.service'));
  for (const pat of [/\[Unit\]/, /ExecStart=/, /WantedBy=default\.target/]) assert.match(linux.content, pat);
  assert.deepEqual(linux.installCmd.slice(0, 2), ['systemctl', '--user']);
  const execLine = linux.content.split('\n').find((l) => l.startsWith('ExecStart='))!;
  assert.ok(execLine.includes('"/opt/hélm node/dist/cli.js"') && !execLine.includes('\r'));

  const tricky = renderServiceSpec({ platform: 'linux', nodePath: '/usr/bin/node', cliEntryPath: '/opt/helmx %n $MAIN/dist/cli.js', dataDir: '/opt/data%-dir' }).content.split('\n').find((l) => l.startsWith('ExecStart='))!;
  assert.ok(tricky.includes('"/opt/helmx %%n $$MAIN/dist/cli.js"') && tricky.includes('"/opt/data%%-dir"'));

  const quoted = renderServiceSpec({ platform: 'linux', nodePath: '/usr/bin/node', cliEntryPath: '/opt/we"ird\\path/cli.js', dataDir: '/tmp/中文 %h $HOME "quoted"', serviceHome: '/tmp/home' });
  const qLine = quoted.content.split('\n').find((l) => l.startsWith('ExecStart='))!;
  assert.ok(qLine.includes('\\"') && qLine.includes('\\\\') && quoted.content.includes('%%h') && quoted.content.includes('$$HOME') && quoted.content.includes('\\"quoted\\"'));

  const envSpec = renderServiceSpec({ platform: 'linux', nodePath: '/usr/bin/node', cliEntryPath: '/opt/helmx/cli.js', dataDir: '/opt/data', serviceHome: '/tmp/home', envPath: '/opt/my tools/bin:/opt/app %h/$HOME:"q"\\s' });
  assert.equal(envSpec.content.split('\n').find((l) => l.startsWith('Environment=')), 'Environment="PATH=/opt/my tools/bin:/opt/app %%h/$HOME:\\"q\\"\\\\s"');
  assert.throws(() => renderServiceSpec({ platform: 'linux', cliEntryPath: '/tmp/cli.js', dataDir: 'bad\nExecStart=/evil' }), /control character/);
  assert.throws(() => renderServiceSpec({ platform: 'linux', cliEntryPath: '/tmp/cli.js', dataDir: '/opt/data', envPath: '/usr/bin\nExecStart=/evil' }), /control character/);

  const win = renderServiceSpec({ platform: 'win32', nodePath: 'C:\\Program Files\\node.exe', cliEntryPath: 'C:\\helmx\\cli.js', dataDir: 'C:\\中文 %USERPROFILE% & $x\\', serviceHome: '/tmp/home' });
  assert.match(win.configPath, /HelmxNode\.xml$/);
  assert.deepEqual([win.installCmd, win.uninstallCmd, win.installCmd.includes('/TR')], [['schtasks', '/Create', '/F', '/TN', 'HelmxNode', '/XML', win.targetPath], ['schtasks', '/Delete', '/F', '/TN', 'HelmxNode'], false]);
  assert.ok(win.content.startsWith('<?xml version="1.0" encoding="UTF-16"?>\r\n') && win.content.includes('%USERPROFILE% &amp; $x'));
  for (const pat of [/<Task version="1\.2" xmlns="http:\/\/schemas\.microsoft\.com\/windows\/2004\/02\/mit\/task">/, /<LogonType>InteractiveToken<\/LogonType>/, /<Command>C:\\Program Files\\node\.exe<\/Command>/, /<ExecutionTimeLimit>PT0S<\/ExecutionTimeLimit>/, /<RestartOnFailure><Interval>PT1M<\/Interval><Count>999<\/Count><\/RestartOnFailure>/]) {
    assert.match(win.content, pat);
  }
  const winSpaces = renderServiceSpec({ platform: 'win32', nodePath: 'C:\\node\\node.exe', cliEntryPath: 'C:\\helmx\\cli.js', dataDir });
  assert.ok(winSpaces.content.includes('&quot;/opt/helmx data&quot;'));
  const xmlText = winSpaces.content.replace(/<!--[\s\S]*?-->/g, '').replace(/<\?[\s\S]*?\?>/g, '').replace(/<\/?[a-zA-Z][^>]*>/g, '').replace(/&(lt|gt|amp|apos|quot);/g, '');
  assert.ok(!/[<>&]/.test(xmlText));
  assert.throws(() => renderServiceSpec({ platform: 'freebsd', cliEntryPath: cliEntry, dataDir }), /unsupported platform/);

  const dir = useTempDir(t, 'helmx-node-svc-status-');
  assert.equal((await cliOk<{ installed: boolean }>(['service', 'status', '--data-dir', dir, '--json'])).installed, false);
  assert.equal(typeof defaultServiceExec.run, 'function');
  for (const sample of [
    { platform: 'win32' as const, code: 0, stdout: '"HelmxNode","Running"', stderr: '', installed: true, running: 'running' },
    { platform: 'win32' as const, code: 1, stdout: '', stderr: 'Access is denied', installed: null, running: 'unknown', detail: /status query command failed/ },
    { platform: 'win32' as const, code: 0, stdout: '"HelmxNode","正在运行"', stderr: '', installed: true, running: 'running' },
    { platform: 'win32' as const, code: 0, stdout: '"HelmxNode","就绪"', stderr: '', installed: true, running: 'stopped' },
    { platform: 'win32' as const, code: 1, stdout: '', stderr: '错误: 系统找不到指定的文件。', installed: false, running: 'unknown' },
    { platform: 'win32' as const, code: 1, stdout: '', stderr: '错误: 指定的任务不存在。', installed: false, running: 'unknown' },
    { platform: 'darwin' as const, code: 0, stdout: '{\n "Label" = "ai.helmx.node";\n "PID" = 1234;\n}', stderr: '', installed: true, running: 'running' },
  ]) {
    const st = await getNodeServiceStatus('/tmp/cli.js', dir, {
      platform: sample.platform, serviceHome: path.join(dir, 'home'),
      execCommand: { run: async () => ({ code: sample.code, stdout: sample.stdout, stderr: sample.stderr }) },
    });
    assert.deepEqual([st.installed, st.running], [sample.installed, sample.running]);
    if (sample.detail) assert.match(st.detail ?? '', sample.detail);
  }
});
