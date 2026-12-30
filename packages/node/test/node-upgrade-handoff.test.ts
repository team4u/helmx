import { NODE_RPC_OFFER } from '@helmx/protocol';
import { controlRequest } from '@helmx/env-io';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { describe, it, type TestContext } from 'vitest';
import { sanitizedHostEnv, useTempDir } from '@helmx/test-kit/node';
import { bindIdentityFromJoinToken, UpgradeCommitUnconfirmedError, type StagedNodeRelease } from '../src/index.js';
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
  waitFor as baseWaitFor,
  writePidFile,
} from './helpers/node-cli-helpers.js';

const wsModulePath = createRequire(import.meta.url).resolve('ws');
const waitFor = (cond: () => boolean | Promise<boolean>, timeoutMs: number, what: string) =>
  baseWaitFor(cond, timeoutMs, what, 100);

const CANDIDATE_SCRIPT = [
  `const offer=${JSON.stringify(NODE_RPC_OFFER)};`,
  "const net=require('node:net'),WS=require(process.env.HELMX_FIXTURE_WS_PATH);",
  "const mode=process.env.HELMX_FIXTURE_MODE??'candidate',id=process.env.HELMX_NODE_INSTANCE_ID,hub=process.env.HELMX_HUB_URL_FIXTURE,att=process.env.HELMX_NODE_UPGRADE_ATTEMPT;",
  "const send=(m)=>{try{process.send(m)}catch{}};",
  "const ctlReady=new Promise(r=>{if(process.platform==='win32'||process.env.HELMX_FIXTURE_BIND_CONTROL!=='1'||!process.env.HELMX_NODE_CONTROL_ENDPOINT)return r();const c=net.createServer();c.listen(process.env.HELMX_NODE_CONTROL_ENDPOINT,()=>{c.unref();r();});c.on('error',()=>r());});",
  "const ws=new WS(hub.replace(/^http/,'ws')+'/ws/node');",
  "ws.on('open',()=>ws.send(JSON.stringify({t:'q',m:'register',a:[{...offer,nodeId:process.env.HELMX_FIXTURE_NODE_ID??'fixture-node',token:process.env.HELMX_FIXTURE_TOKEN??'fix:s',hostname:'fix',platform:process.platform,...(att?{upgradeAttemptId:att,pendingActivation:true}:{})}],i:'r1'})));",
  "ws.on('message',raw=>{let m;try{m=JSON.parse(typeof raw==='string'?raw:Buffer.from(raw).toString('utf8'))}catch{return}if(m?.m==='nodeProbeUpgrade')return ws.send(JSON.stringify({t:'s',i:m.i,r:m.a[0]}));if(m?.t==='s'&&m.i==='r1'){const ok=m.r?.ok===true;ctlReady.then(()=>{send({type:'helmx-node.ready',pid:process.pid,instanceId:id,state:ok?'registered':'starting'});if(mode==='exit'){try{process.disconnect();process.exit(0)}catch{}}if(ok&&mode==='vanish')setTimeout(()=>{try{process.disconnect()}catch{}},30);});}});",
  "ws.on('error',()=>{if(mode==='exit'){try{process.exit(0)}catch{}}else ctlReady.then(()=>send({type:'helmx-node.ready',pid:process.pid,instanceId:id,state:'starting'}));});",
  "if(mode==='starting'||mode==='exit')setTimeout(()=>ctlReady.then(()=>{send({type:'helmx-node.ready',pid:process.pid,instanceId:id,state:'starting'});if(mode==='exit')process.exit(0);}),30);",
  "let act=false;process.on('message',m=>{if(!m||m.type!=='helmx-node.activate')return;if(m.pid!==process.pid||m.attemptId!==att)return send({type:'helmx-node.activate-rejected',attemptId:m.attemptId,reason:'context mismatch'});if(mode==='no-ack'||mode==='vanish')return;act=true;send({type:'helmx-node.activated',attemptId:m.attemptId});try{if(process.connected)process.disconnect()}catch{}});",
  "process.on('disconnect',()=>{",
  "  if(mode==='vanish')require('node:fs').writeFileSync(__filename+'.disconnected','');",
  "  else if(!act&&mode!=='no-ack')process.exit(0);",
  "});",
].join('\n');

async function prepareWithFixture(opts: {
  dir: string; hubUrl: string; mode: 'candidate' | 'no-ack' | 'vanish' | 'starting' | 'exit'; oldRecord?: HandoffPidRecord; activateAckTimeoutMs?: number; bindControl?: boolean;
  onPidWritten?(record: HandoffPidRecord): void;
}) {
  const scriptPath = path.join(opts.dir, 'candidate-fixture.cjs');
  await fs.writeFile(scriptPath, CANDIDATE_SCRIPT, 'utf8');
  let record: HandoffPidRecord | null = opts.oldRecord ?? null;
  const store = {
    readPidRecord: async () => record,
    writePidRecord: async (r: HandoffPidRecord) => { record = r; opts.onPidWritten?.(r); },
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
  it.for(['starting', 'exit'] as const)('rejects %s candidate without leaving a control socket', async (mode, t) => {
    const dir = useTempDir(t, `helmx-handoff-${mode}-`);
    const { replacement, error } = await prepareWithFixture({
      dir, hubUrl: 'http://127.0.0.1:1', mode, bindControl: mode === 'starting',
      oldRecord: mode === 'starting' ? { pid: 424242, instanceId: 'b'.repeat(32), endpoint: path.join(dir, 'old2.sock') } : undefined,
    });
    assert.equal(replacement, undefined);
    assert.ok(error);
    if (mode === 'starting') assert.match(error.message, /starting|registered/);
    if (process.platform !== 'win32') assert.deepEqual((await fs.readdir(dir)).filter(n => n.endsWith('.sock')), []);
  });

  it.for([
    { action: 'commit', mode: 'candidate', nonce: 'a', endpoint: 'old.sock' },
    { action: 'lost ACK', mode: 'no-ack', nonce: 'c', endpoint: 'old3.sock', activateAckTimeoutMs: 400 },
    { action: 'IPC disconnected', mode: 'vanish', nonce: 'e', endpoint: 'old5.sock', activateAckTimeoutMs: 1_500 },
    { action: 'abort', mode: 'candidate', nonce: 'd', endpoint: 'old4.sock' },
  ] as const)('real candidate IPC and PID ownership on $action', async (scenario, t) => {
    const { action, nonce, endpoint } = scenario;
    const dir = useTempDir(t, `helmx-handoff-${nonce}-`);
    const hub = await openTokenHub(t, { expectedToken: 'cand:s' });
    const oldRecord = { pid: process.pid, instanceId: nonce.repeat(32), endpoint: path.join(dir, endpoint) };
    const { replacement, store, error } = await prepareWithFixture({ ...scenario, dir, oldRecord, hubUrl: hub.url, bindControl: action === 'abort' });
    assert.ok(replacement, error?.message);
    const { pid } = replacement;
    const alive = () => realIsAlive(pid);
    assert.ok(pid > 0 && alive());
    assert.deepEqual(store.get(), oldRecord);
    const checkSockets = async (count: number) => {
      if (process.platform !== 'win32') assert.equal((await fs.readdir(dir)).filter(n => n.endsWith('.sock')).length, count);
    };
    try {
      if (action === 'commit' || action === 'lost ACK') {
        if (action === 'commit') await replacement.commit();
        else await assert.rejects(replacement.commit(), UpgradeCommitUnconfirmedError);
        assert.ok(alive() && store.get()?.pid === pid && store.get()?.instanceId !== oldRecord.instanceId);
        await assert.rejects(replacement.abort(), /refusing abort|was sent/);
      } else {
        if (action === 'IPC disconnected') {
          const marker = path.join(dir, 'candidate-fixture.cjs.disconnected');
          await waitFor(() => fs.access(marker).then(() => true, () => false), 5_000, 'candidate disconnected IPC');
          await assert.rejects(replacement.commit(), (e: Error) =>
            !(e instanceof UpgradeCommitUnconfirmedError) && /activate not sent|rolling back safely|not ready to commit/.test(e.message));
        } else await checkSockets(1);
        await replacement.abort();
        await waitFor(() => !alive(), 5_000, 'safe rollback kills candidate');
        await checkSockets(0);
        assert.deepEqual(store.get(), oldRecord);
      }
    } finally {
      if (alive()) process.kill(pid, 'SIGKILL');
      await waitFor(() => !alive(), 5_000, 'candidate exits');
    }
  });

  it.for(['restore', 'remove', 'different PID', 'different instance'] as const)('IPC disconnect after PID write before activate: %s', async (ownership, t) => {
    const dir = useTempDir(t, 'helmx-handoff-unsent-');
    const hub = await openTokenHub(t, { expectedToken: 'cand:s' });
    const oldRecord = ownership === 'remove' ? undefined : { pid: process.pid, instanceId: 'a'.repeat(32), endpoint: path.join(dir, 'old.sock') };
    // Close the parent's channel synchronously in the PID write, without racing a child-side timer.
    const spawned: ChildProcess[] = [];
    const capture = (event: unknown) => spawned.push((event as { process: ChildProcess }).process);
    const children = channel('child_process');
    children.subscribe(capture);
    let candidate: ChildProcess | undefined;
    const { replacement, store, error } = await prepareWithFixture({
      dir, hubUrl: hub.url, mode: 'no-ack', oldRecord,
      onPidWritten(record) { if (candidate?.connected && candidate.pid === record.pid) candidate.disconnect(); },
    }).finally(() => children.unsubscribe(capture));
    assert.ok(replacement, error?.message);
    candidate = spawned.find(child => child.pid === replacement.pid);
    if (!candidate) { await replacement.abort(); assert.fail('missing candidate process handle'); }
    try {
      await assert.rejects(replacement.commit(), (e: Error) =>
        !(e instanceof UpgradeCommitUnconfirmedError) && /rolling back safely/.test(e.message));
      const current = store.get();
      assert.ok(current && current.pid === candidate.pid);
      assert.equal(candidate.connected, false);
      const successor = ownership === 'different PID' ? { ...current, pid: process.pid }
        : ownership === 'different instance' ? { ...current, instanceId: 'b'.repeat(32) } : undefined;
      if (successor) await store.writePidRecord(successor);
      await replacement.abort();
      assert.deepEqual(store.get(), successor ?? oldRecord ?? null);
      await waitFor(() => !realIsAlive(replacement.pid), 5_000, 'unactivated candidate exits');
    } finally {
      candidate.kill('SIGKILL');
    }
  });

  it('upgrade CLI: --check offline, no daemon in release mode, flag exclusivity, and USAGE/status version', async (t) => {
    const dir = useTempDir(t, 'helmx-handoff-cli-');
    assert.match((await cliFail(['upgrade', '--check', '--data-dir', dir, '--registry', 'http://127.0.0.1:1', '--json'])).message, /query|failed/);
    assert.equal(existsSync(path.join(dir, 'node.pid')), false);

    await bindIdentityFromJoinToken(dir, 'upg-norun:s', 'http://127.0.0.1:1');
    assert.match((await cliFail(['upgrade', '--data-dir', dir, '--json'], { installMode: 'release' })).message, /run helmx-node start/);

    for (const [args, pat] of [
      [['upgrade', '--check', '--version', '1.2.3', '--data-dir', dir, '--json'], /mutually exclusive/],
      [['upgrade', '--check', '--force', '--data-dir', dir, '--json'], /mutually exclusive/],
      [['upgrade', '--no-such-flag', '--data-dir', dir, '--json'], /unknown option/],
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

    assert.ok((await controlRequest(record.endpoint, { type: 'status', instanceId: record.instanceId }, 10_000))?.ok === true);
    for (const targetVersion of ['not-semver', 'bad']) {
      const upg = await controlRequest(record.endpoint, { type: 'upgrade', instanceId: record.instanceId, input: { targetVersion } }, 10_000);
      assert.equal(upg?.ok, false);
      assert.match(upg?.error ?? '', /source_mode|not_supported|invalid|SemVer|reject/);
      assert.ok(realIsAlive(record.pid));
    }
    await cliOk(['status', '--data-dir', dir, '--json']);
    await cliOk(['stop', '--data-dir', dir, '--json']);
    await waitFor(() => !realIsAlive(record.pid), 10_000, 'daemon exits');
  });

  it.for(['SIGKILL', 'SIGTERM'] as const)('foreground launcher tracks daemon through %s', async (signal, t) => {
    if (signal === 'SIGTERM' && process.platform === 'win32') return t.skip('Windows lacks POSIX SIGTERM handling');
    const dir = openDaemonDir(t, 'helmx-handoff-launcher-');
    const expectedToken = signal === 'SIGKILL' ? 'upg-launch:s' : 'upg-sigterm:s';
    const hub = await openTokenHub(t, { expectedToken });
    await bindIdentityFromJoinToken(dir, expectedToken, hub.url);
    const launcher = spawnLauncher(t, dir, hub.url);
    const record = await waitForTrackedDaemon(launcher, dir);
    launcher.child.kill(signal);
    await waitFor(() => !realIsAlive(launcher.child.pid ?? 0), 15_000, `launcher exits (${launcher.stderr().trim()})`);
    if (signal === 'SIGKILL') {
      assert.ok(realIsAlive(record.pid));
      assert.equal((await cliOk<{ outcome: string }>(['stop', '--data-dir', dir, '--json'])).outcome, 'stopped');
    }
    await waitFor(() => !realIsAlive(record.pid), 15_000, `daemon stops via control channel (${launcher.stderr().trim()})`);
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
