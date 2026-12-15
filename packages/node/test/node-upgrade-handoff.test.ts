import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { describe, it, type TestContext } from 'vitest';
import { sanitizedHostEnv, useTempDir } from '@helmx/test-kit/node';
import { bindIdentityFromJoinToken } from '../src/daemon/index.js';
import { UpgradeCommitUnconfirmedError, type StagedNodeRelease } from '../src/daemon/upgrader.js';
import { prepareNodeReplacement, type HandoffPidRecord } from '../src/daemon/upgrade-handoff.js';
import { fixtureEndpoint, startFixtureControl } from './helpers/fixture-control.js';
import {
  DIST_CLI_ENTRY,
  SRC_CLI_ENTRY,
  USE_DIST_CLI,
  cliFail,
  cliOk,
  openDaemonDir,
  openTokenHub,
  realIsAlive,
  runCli,
  sendRawControl,
  waitFor as baseWaitFor,
  writePidFile,
} from './helpers/node-cli-helpers.js';

const wsModulePath = createRequire(import.meta.url).resolve('ws');
const waitFor = (cond: () => boolean | Promise<boolean>, timeoutMs: number, what: string) =>
  baseWaitFor(cond, timeoutMs, what, 100);

const CANDIDATE_SCRIPT = [
  "const net=require('node:net'),WS=require(process.env.HELMX_FIXTURE_WS_PATH);",
  "const mode=process.env.HELMX_FIXTURE_MODE??'candidate',id=process.env.HELMX_NODE_INSTANCE_ID,hub=process.env.HELMX_HUB_URL_FIXTURE,att=process.env.HELMX_NODE_UPGRADE_ATTEMPT;",
  "const send=(m)=>{try{process.send(m)}catch{}};",
  "const ctlReady=new Promise(r=>{if(process.platform==='win32'||process.env.HELMX_FIXTURE_BIND_CONTROL!=='1'||!process.env.HELMX_NODE_CONTROL_ENDPOINT)return r();const c=net.createServer();c.listen(process.env.HELMX_NODE_CONTROL_ENDPOINT,()=>{c.unref();r();});c.on('error',()=>r());});",
  "const ws=new WS(hub.replace(/^http/,'ws')+'/ws/node');",
  "ws.on('open',()=>ws.send(JSON.stringify({t:'q',m:'register',a:[{nodeId:process.env.HELMX_FIXTURE_NODE_ID??'fixture-node',token:process.env.HELMX_FIXTURE_TOKEN??'fix:s',hostname:'fix',platform:process.platform,...(att?{upgradeAttemptId:att}:{})}],i:'r1'})));",
  "ws.on('message',raw=>{let m;try{m=JSON.parse(typeof raw==='string'?raw:Buffer.from(raw).toString('utf8'))}catch{return}if(m?.t==='s'&&m.i==='r1'){const ok=m.r?.ok===true;ctlReady.then(()=>{send({type:'helmx-node.ready',pid:process.pid,instanceId:id,state:ok?'registered':'starting'});if(mode==='exit'){try{process.disconnect();process.exit(0)}catch{}}if(ok&&mode==='vanish')setTimeout(()=>{try{process.disconnect()}catch{}},30);});}});",
  "ws.on('error',()=>{if(mode==='exit'){try{process.exit(0)}catch{}}else ctlReady.then(()=>send({type:'helmx-node.ready',pid:process.pid,instanceId:id,state:'starting'}));});",
  "if(mode==='starting'||mode==='exit')setTimeout(()=>ctlReady.then(()=>{send({type:'helmx-node.ready',pid:process.pid,instanceId:id,state:'starting'});if(mode==='exit')process.exit(0);}),30);",
  "let act=false;process.on('message',m=>{if(!m||m.type!=='helmx-node.activate')return;if(m.pid!==process.pid||m.attemptId!==att)return send({type:'helmx-node.activate-rejected',attemptId:m.attemptId,reason:'context mismatch'});if(mode==='no-ack'||mode==='vanish')return;act=true;send({type:'helmx-node.activated',attemptId:m.attemptId});try{if(process.connected)process.disconnect()}catch{}});",
  "process.on('disconnect',()=>{if(!act&&mode!=='no-ack'&&mode!=='vanish')process.exit(0);});",
].join('\n');

async function prepareWithFixture(opts: {
  dir: string; hubUrl: string; mode: string; oldRecord?: HandoffPidRecord; activateAckTimeoutMs?: number; bindControl?: boolean;
}) {
  const scriptPath = path.join(opts.dir, 'candidate-fixture.cjs');
  await fs.writeFile(scriptPath, CANDIDATE_SCRIPT, 'utf8');
  let record: HandoffPidRecord | null = opts.oldRecord ?? null;
  const store = {
    readPidRecord: async () => record,
    writePidRecord: async (r: HandoffPidRecord) => { record = r; },
    removePidFile: async () => { record = null; },
    get: () => record,
  };
  const release: StagedNodeRelease = { version: '9.9.9', releaseDir: opts.dir, entries: { entryPath: scriptPath }, reused: false };
  try {
    const replacement = await prepareNodeReplacement(release, { attemptId: 'attempt-test-1', previousVersion: '0.1.0', targetVersion: '9.9.9' }, {
      dataDir: opts.dir, hubUrl: opts.hubUrl, logPath: path.join(opts.dir, 'candidate.log'), controlEndpoint: fixtureEndpoint, ...store,
      env: {
        ...sanitizedHostEnv(), HELMX_FIXTURE_MODE: opts.mode, HELMX_HUB_URL_FIXTURE: opts.hubUrl,
        HELMX_FIXTURE_NODE_ID: 'cand-node', HELMX_FIXTURE_TOKEN: 'cand:s', HELMX_FIXTURE_WS_PATH: wsModulePath, HELMX_VERSION_OVERRIDE: '0.1.0',
        ...(opts.bindControl ? { HELMX_FIXTURE_BIND_CONTROL: '1' } : {}),
      },
      ...(opts.activateAckTimeoutMs !== undefined ? { activateAckTimeoutMs: opts.activateAckTimeoutMs } : {}),
    });
    return { replacement, store, error: undefined };
  } catch (error) {
    return { replacement: undefined, store, error: error instanceof Error ? error : new Error(String(error)) };
  }
}

interface Launcher { child: ChildProcess; closed: Promise<void>; stdout(): string; stderr(): string; }

function spawnLauncher(t: TestContext, dir: string, hubUrl: string): Launcher {
  const args = USE_DIST_CLI ? [DIST_CLI_ENTRY, 'start', '--data-dir', dir] : ['--import', import.meta.resolve('tsx'), SRC_CLI_ENTRY, 'start', '--data-dir', dir];
  const child = spawn(process.execPath, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...sanitizedHostEnv(), HELMX_HUB_URL: hubUrl, HELMX_NODE_LAUNCHER_POLL_MS: '100' },
  });
  const closed = new Promise<void>((res) => child.once('close', () => res()));
  let stdout = '', stderr = '';
  child.stdout?.on('data', (c: Buffer) => (stdout += c.toString('utf8')));
  child.stderr?.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
  t.onTestFinished(async () => { child.kill('SIGKILL'); await closed; });
  return { child, closed, stdout: () => stdout, stderr: () => stderr };
}

async function waitForTrackedDaemon(launcher: Launcher, dir: string): Promise<HandoffPidRecord> {
  await waitFor(
    async () => (await fs.readFile(path.join(dir, 'node.pid'), 'utf8').then(() => true, () => false)) && /launcher/.test(launcher.stdout()),
    30_000, 'launcher spawns daemon',
  );
  const record = JSON.parse(await fs.readFile(path.join(dir, 'node.pid'), 'utf8')) as HandoffPidRecord;
  assert.ok(record.pid > 0 && realIsAlive(record.pid) && realIsAlive(launcher.child.pid ?? 0) && /launcher/.test(launcher.stdout()));
  return record;
}

describe('node-upgrade-handoff', { concurrent: true }, () => {
  it('prepareNodeReplacement: real IPC ready -> activate -> activated writes new pid on commit', async (t) => {
    const dir = useTempDir(t, 'helmx-handoff-ok-');
    const hub = await openTokenHub(t, { expectedToken: 'cand:s' });
    const oldRecord: HandoffPidRecord = { pid: process.pid, instanceId: 'a'.repeat(32), endpoint: '/tmp/old.sock' };
    const { replacement, store, error } = await prepareWithFixture({ dir, hubUrl: hub.url, mode: 'candidate', oldRecord });
    assert.ok(replacement !== undefined, error?.message);
    t.onTestFinished(() => replacement.abort().catch(() => undefined));
    assert.ok(replacement.pid > 0 && realIsAlive(replacement.pid) && store.get()?.pid === process.pid);

    await replacement.commit();
    assert.ok(store.get()?.pid === replacement.pid && store.get()?.instanceId !== oldRecord.instanceId && realIsAlive(replacement.pid));
    process.kill(replacement.pid, 'SIGKILL');
    await waitFor(() => !realIsAlive(replacement.pid), 5_000, 'candidate exits');
  });

  it('prepareNodeReplacement rejects unready/exiting candidates and leaves no orphan control socket', async (t) => {
    const dir1 = useTempDir(t, 'helmx-handoff-starting-');
    const r1 = await prepareWithFixture({ dir: dir1, hubUrl: 'http://127.0.0.1:1', mode: 'starting', oldRecord: { pid: 424242, instanceId: 'b'.repeat(32), endpoint: '/tmp/old2.sock' }, bindControl: true });
    assert.equal(r1.replacement, undefined);
    assert.match(r1.error?.message ?? '', /starting|registered/);
    if (process.platform !== 'win32') assert.deepEqual((await fs.readdir(dir1)).filter((n) => n.endsWith('.sock')), []);

    const dir2 = useTempDir(t, 'helmx-handoff-exit-');
    const r2 = await prepareWithFixture({ dir: dir2, hubUrl: 'http://127.0.0.1:1', mode: 'exit' });
    assert.ok(r2.replacement === undefined && r2.error !== undefined);
  });

  it('prepareNodeReplacement throws UpgradeCommitUnconfirmedError on lost ACK without rollback or killing candidate', async (t) => {
    const dir = useTempDir(t, 'helmx-handoff-noack-');
    const hub = await openTokenHub(t, { expectedToken: 'cand:s' });
    const { replacement, store, error } = await prepareWithFixture({ dir, hubUrl: hub.url, mode: 'no-ack', oldRecord: { pid: process.pid, instanceId: 'c'.repeat(32), endpoint: '/tmp/old3.sock' }, activateAckTimeoutMs: 400 });
    assert.ok(replacement !== undefined, error?.message);
    await assert.rejects(() => replacement.commit(), (caught: unknown) => {
      for (let cur: unknown = caught, d = 0; d < 8 && cur != null; d += 1, cur = (cur as { cause?: unknown }).cause) {
        if (cur instanceof UpgradeCommitUnconfirmedError) return true;
      }
      return false;
    });
    assert.ok(store.get()?.pid === replacement.pid && realIsAlive(replacement.pid));
    await assert.rejects(() => replacement.abort(), /refusing abort|was sent/);
    process.kill(replacement.pid, 'SIGKILL');
    await waitFor(() => !realIsAlive(replacement.pid), 5_000, 'candidate exits');
  });

  it('prepareNodeReplacement rolls back safely on IPC disconnect before activate and on explicit abort', async (t) => {
    const hub = await openTokenHub(t, { expectedToken: 'cand:s' });
    const dirV = useTempDir(t, 'helmx-handoff-vanish-');
    const vanish = await prepareWithFixture({ dir: dirV, hubUrl: hub.url, mode: 'vanish', oldRecord: { pid: process.pid, instanceId: 'e'.repeat(32), endpoint: '/tmp/old5.sock' }, activateAckTimeoutMs: 1_500 });
    assert.ok(vanish.replacement !== undefined && realIsAlive(vanish.replacement.pid), vanish.error?.message);
    await new Promise((r) => setTimeout(r, 200));
    await assert.rejects(() => vanish.replacement!.commit(), (caught: unknown) => {
      assert.equal(caught instanceof UpgradeCommitUnconfirmedError, false);
      assert.match(caught instanceof Error ? caught.message : String(caught), /activate not sent|rolling back safely|not ready to commit/);
      return true;
    });
    await vanish.replacement.abort();
    await waitFor(() => !realIsAlive(vanish.replacement!.pid), 5_000, 'safe rollback kills candidate');
    assert.deepEqual([vanish.store.get()?.pid, vanish.store.get()?.instanceId], [process.pid, 'e'.repeat(32)]);

    const dirA = useTempDir(t, 'helmx-handoff-abort-');
    const aborted = await prepareWithFixture({ dir: dirA, hubUrl: hub.url, mode: 'candidate', oldRecord: { pid: process.pid, instanceId: 'd'.repeat(32), endpoint: '/tmp/old4.sock' }, bindControl: true });
    assert.ok(aborted.replacement !== undefined, aborted.error?.message);
    if (process.platform !== 'win32') assert.equal((await fs.readdir(dirA)).filter((n) => n.endsWith('.sock')).length, 1);
    await aborted.replacement.abort();
    await waitFor(() => !realIsAlive(aborted.replacement!.pid), 5_000, 'abort kills candidate');
    if (process.platform !== 'win32') assert.deepEqual((await fs.readdir(dirA)).filter((n) => n.endsWith('.sock')), []);
    assert.deepEqual([aborted.store.get()?.pid, aborted.store.get()?.instanceId], [process.pid, 'd'.repeat(32)]);
  });

  it('upgrade CLI: --check offline, no daemon in release mode, flag exclusivity, and USAGE/status version', async (t) => {
    const dir = useTempDir(t, 'helmx-handoff-cli-');
    assert.match((await cliFail(['upgrade', '--check', '--data-dir', dir, '--registry', 'http://127.0.0.1:1', '--json'])).message, /query|failed/);
    assert.equal(existsSync(path.join(dir, 'node.pid')), false);

    await bindIdentityFromJoinToken(dir, 'upg-norun:s', 'http://127.0.0.1:1');
    assert.match((await cliFail(['upgrade', '--data-dir', dir, '--json'], { installMode: 'release' })).message, /run helmx-node start/);

    for (const [args, pat] of [
      [['upgrade', '--check', '--version', '1.2.3', '--data-dir', '/tmp/x', '--json'], /mutually exclusive/],
      [['upgrade', '--check', '--force', '--data-dir', '/tmp/x', '--json'], /mutually exclusive/],
      [['upgrade', '--no-such-flag', '--data-dir', '/tmp/x', '--json'], /unknown option/],
    ] as const) assert.match((await cliFail([...args])).message, pat);

    const help = await runCli(['--help']);
    assert.equal(help.code, 0);
    for (const pat of [/upgrade \[--check\]/, /--version <ver>/, /--registry <url>/, /--check/, /--force/]) assert.match(help.out, pat);
    assert.match((await cliOk<{ version: string }>(['status', '--data-dir', dir, '--json'])).version, /^\d+\.\d+\.\d+/);
  });

  it('source mode CLI: upgrade rejects with source_mode without creating current.json, and start/status ignore historical current.json', async (t) => {
    const dir = useTempDir(t, 'helmx-handoff-source-');
    await bindIdentityFromJoinToken(dir, 'src-cli:s', 'http://127.0.0.1:1');

    const upg = await cliFail(['upgrade', '--data-dir', dir, '--json']);
    assert.deepEqual([upg.raw.out, upg.code, existsSync(path.join(dir, 'current.json'))], ['', 'source_mode', false]);
    assert.match(upg.message, /source_mode/);
    assert.match(upg.message, /restart/);

    const stagedEntry = path.join(dir, 'releases', '7.7.7', 'dist', 'cli.js');
    await fs.mkdir(path.dirname(stagedEntry), { recursive: true });
    await fs.writeFile(stagedEntry, '#!/usr/bin/env node\n', 'utf8');
    await fs.writeFile(path.join(dir, 'current.json'), `${JSON.stringify({ version: '7.7.7', updatedAt: new Date().toISOString(), entries: { entryPath: stagedEntry } })}\n`, 'utf8');

    const st = await cliOk<{ version: string; installMode: string }>(['status', '--data-dir', dir, '--json']);
    assert.ok(st.installMode === 'source' && st.version !== '7.7.7');

    const srcArgs: string[][] = [];
    await cliOk(['start', '-d', '--data-dir', dir, '--json'], {
      isAlive: () => false,
      spawnDaemon: async (o) => { srcArgs.push([...o.args]); return { pid: 11111, readyState: 'starting', logPath: path.join(dir, 'node.log') }; },
    });
    assert.ok(srcArgs[0]![0]!.endsWith(path.join('src', 'cli.ts')));
    await fs.rm(path.join(dir, 'node.pid'), { force: true });

    const relArgs: string[][] = [];
    await cliOk(['start', '-d', '--data-dir', dir, '--json'], {
      installMode: 'release', isAlive: () => false,
      spawnDaemon: async (o) => { relArgs.push([...o.args]); return { pid: 22222, readyState: 'starting', logPath: path.join(dir, 'node.log') }; },
    });
    assert.equal(relArgs[0]![0], stagedEntry);
  });

  it('control channel upgrade rejects invalid requests without crashing daemon and keeps status/stop functional', async (t) => {
    const dir = openDaemonDir(t, 'helmx-handoff-ctl-');
    const hub = await openTokenHub(t, { expectedToken: 'upg-ctl:s' });
    await bindIdentityFromJoinToken(dir, 'upg-ctl:s', hub.url);
    const started = await cliOk<{ pid: number }>(['start', '-d', '--data-dir', dir, '--json']);
    const record = JSON.parse(await fs.readFile(path.join(dir, 'node.pid'), 'utf8')) as HandoffPidRecord;
    assert.equal(record.pid, started.pid);

    assert.ok((await sendRawControl(record.endpoint, { type: 'status', instanceId: record.instanceId }))?.ok === true);
    for (const targetVersion of ['not-semver', 'bad']) {
      const upg = await sendRawControl(record.endpoint, { type: 'upgrade', instanceId: record.instanceId, input: { targetVersion } });
      assert.equal(upg?.ok, false);
      assert.match(upg?.error ?? '', /source_mode|not_supported|invalid|SemVer|reject/);
      assert.ok(realIsAlive(record.pid));
    }
    await cliOk(['status', '--data-dir', dir, '--json']);
    await cliOk(['stop', '--data-dir', dir, '--json']);
    await waitFor(() => !realIsAlive(record.pid), 10_000, 'daemon exits');
  });

  it('foreground launcher spawns/tracks daemon; SIGKILL leaves daemon alive, SIGTERM stops tracked daemon cleanly', async (t) => {
    const dir1 = openDaemonDir(t, 'helmx-handoff-launcher-');
    const hub1 = await openTokenHub(t, { expectedToken: 'upg-launch:s' });
    await bindIdentityFromJoinToken(dir1, 'upg-launch:s', hub1.url);
    const l1 = spawnLauncher(t, dir1, hub1.url);
    const rec1 = await waitForTrackedDaemon(l1, dir1);
    l1.child.kill('SIGKILL');
    await waitFor(() => !realIsAlive(l1.child.pid ?? 0), 15_000, `launcher exits (${l1.stderr().trim()})`);
    assert.ok(realIsAlive(rec1.pid));
    assert.equal((await cliOk<{ outcome: string }>(['stop', '--data-dir', dir1, '--json'])).outcome, 'stopped');
    await waitFor(() => !realIsAlive(rec1.pid), 15_000, 'daemon stops via control channel');

    if (process.platform === 'win32') return;
    const dir2 = openDaemonDir(t, 'helmx-ho-sigterm-');
    const hub2 = await openTokenHub(t, { expectedToken: 'upg-sigterm:s' });
    await bindIdentityFromJoinToken(dir2, 'upg-sigterm:s', hub2.url);
    const l2 = spawnLauncher(t, dir2, hub2.url);
    const rec2 = await waitForTrackedDaemon(l2, dir2);
    l2.child.kill('SIGTERM');
    await waitFor(() => !realIsAlive(l2.child.pid ?? 0), 15_000, `launcher exits (${l2.stderr().trim()})`);
    await waitFor(() => !realIsAlive(rec2.pid), 15_000, `daemon stops via control channel (${l2.stderr().trim()})`);
  });

  it.for([
    { name: 'replacement pid + previousPid', args: ['upgrade'], upgradeResult: { ok: true, previousVersion: '0.1.0', targetVersion: '9.9.9', upgraded: true, pid: 424242 }, fail: false, expected: { pid: 424242, upgraded: true } },
    { name: 'valid no-op without candidate pid', args: ['upgrade', '--version', '0.1.0'], upgradeResult: { ok: true, previousVersion: '0.1.0', targetVersion: '0.1.0', upgraded: false }, fail: false, expected: { pid: undefined, upgraded: false } },
    { name: 'invalid result envelope rejects non-zero', args: ['upgrade'], upgradeResult: { foo: 'bar' }, fail: true, expected: { code: 'invalid_upgrade_result', msg: /refusing to assume success/ } },
  ])('upgrade control envelope: $name', async ({ args, upgradeResult, fail, expected }, t) => {
    const dir = useTempDir(t, 'helmx-handoff-env-');
    const instanceId = 'ab'.repeat(16);
    const control = await startFixtureControl({ dataDir: dir, instanceId, upgradeResult });
    t.onTestFinished(() => control.close());
    await writePidFile(dir, { pid: process.pid, instanceId, endpoint: control.endpoint });
    if (fail) {
      const e = await cliFail([...args, '--data-dir', dir, '--json'], { isAlive: () => true, installMode: 'release' });
      assert.deepEqual([e.raw.out, e.code], ['', expected.code]);
      assert.match(e.message, expected.msg!);
    } else {
      const p = await cliOk<{ pid?: number; previousPid: number; upgraded: boolean }>([...args, '--data-dir', dir, '--json'], { isAlive: () => true, installMode: 'release' });
      assert.deepEqual([p.pid, p.previousPid, p.upgraded], [expected.pid, process.pid, expected.upgraded]);
    }
  });

  it('status prefers live control-channel version and falls back to current.json when offline', async (t) => {
    const dir = useTempDir(t, 'helmx-handoff-ver-');
    const instanceId = 'ef'.repeat(16);
    const control = await startFixtureControl({ dataDir: dir, instanceId, statusVersion: '99.9.9' });
    t.onTestFinished(() => control.close());
    await fs.writeFile(path.join(dir, 'current.json'), `${JSON.stringify({ version: '0.0.1-current', updatedAt: new Date().toISOString(), entries: { entryPath: '/nonexistent/cli.js' } })}\n`, 'utf8');
    await writePidFile(dir, { pid: process.pid, instanceId, endpoint: control.endpoint });

    const live = await cliOk<{ version: string; state: string }>(['status', '--data-dir', dir, '--json'], { isAlive: () => true, installMode: 'release' });
    assert.deepEqual([live.version, live.state], ['99.9.9', 'registered']);

    await fs.rm(path.join(dir, 'node.pid'), { force: true });
    const off = await cliOk<{ version: string; pid: number | null; installMode: string }>(['status', '--data-dir', dir, '--json'], { installMode: 'release' });
    assert.deepEqual([off.version, off.installMode, off.pid], ['0.0.1-current', 'release', null]);
  });
});
