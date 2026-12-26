import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'vitest';
import { deferred, withTimeout } from '@helmx/test-kit';
import { isProcessAlive } from '@helmx/env-io';
import { useTempDir } from '@helmx/test-kit/node';
import { createSocketBirpcEvents } from '@helmx/env-io/internal/ws';
import { createReaderRegistry } from '../src/daemon/env-rpc-readers.js';
import { createNodeEnvRpcServer } from '../src/daemon/env-rpc-server.js';
import { assertRpcErr, openEnvRpcServer, saveEnv, waitFor as baseWaitFor } from './helpers/node-cli-helpers.js';

const waitFor = (cond: () => boolean | Promise<boolean>, timeoutMs: number, what: string) =>
  baseWaitFor(cond, timeoutMs, what, 10);

test('envFlushFile & envFlushDir: ok/type-mismatch/missing/post-dispose; dispose is terminal; null/unknown guard', async (t) => {
  const { dir, server } = openEnvRpcServer(t, 'flush-');
  await fs.writeFile(path.join(dir, 'f.txt'), 'data');
  await fs.mkdir(path.join(dir, 'd'));

  const targets = [
    ['envFlushFile', 'f.txt', 'd', 'is_directory'],
    ['envFlushDir', 'd', 'f.txt', 'not_directory'],
  ] as const;
  for (const [method, path, wrong, code] of targets) {
    assert.deepEqual(await server[method]({ path }), { ok: true, value: null });
    assertRpcErr(await server[method]({ path: wrong }), code);
    assertRpcErr(await server[method]({ path: 'no-such' }), 'not_found');
  }
  assertRpcErr(await server.envReadTextFile(null as never), 'invalid', /RPC input must be an object/);
  assertRpcErr(await server.envTextReaderRead({ readerId: 'r999' }), 'not_found');

  assert.equal((await server.envOpenTextLineReader({ path: 'f.txt' })).ok, true);
  await server.dispose();
  assert.equal(server.getOpenReaderCount(), 0);
  for (const [method, path] of targets) assertRpcErr(await server[method]({ path }), 'aborted');
  assertRpcErr(await server.envReadTextFile({ path: 'f.txt' }), 'aborted');
  assertRpcErr(await server.envOpenTextLineReader({ path: 'f.txt' }), 'aborted');
});

test('envExec never leaks host HELMX_TOKEN or case-variant Helmx_Token while honoring input.env and inheritEnv:false', async (t) => {
  const PROBE = 'NODE_TEST_HOST_BASELINE_PROBE';
  saveEnv(t, {
    HELMX_TOKEN: 'host-secret-token-do-not-leak',
    Helmx_Token: 'mixed-case-host-credential',
    [PROBE]: 'host-baseline-must-not-leak',
  });
  let mixedOut = '';
  const { dir, server } = openEnvRpcServer(t, 'token-iso-', {
    shellEnv: { HELMX_HUB_URL: 'http://hub:3202', HELMX_DATA_DIR: 'DATA_MARKER' },
    onExecOutput: (e) => { if (e.execId === 'mixed-token') mixedOut += e.text; },
  });

  await server.envExec({
    execId: 't1-dump',
    command: `node -e 'require("fs").writeFileSync("env-dump.json", JSON.stringify({token:process.env.HELMX_TOKEN??null,hub:process.env.HELMX_HUB_URL??null,hasPath:!!process.env.PATH,hasHome:!!process.env.HOME,data:process.env.HELMX_DATA_DIR??null,probe:process.env.${PROBE}??null}))'`,
    timeout: 30,
  });
  const d1 = JSON.parse(await fs.readFile(path.join(dir, 'env-dump.json'), 'utf8')) as Record<string, unknown>;
  assert.deepEqual(d1, { token: null, hub: 'http://hub:3202', hasPath: true, hasHome: true, data: 'DATA_MARKER', probe: 'host-baseline-must-not-leak' });

  await server.envExec({
    execId: 't2',
    command: 'node -e \'require("fs").writeFileSync("env-dump2.json", JSON.stringify({token:process.env.HELMX_TOKEN??null}))\'',
    env: { HELMX_TOKEN: 'managed-token-xyz' },
    timeout: 30,
  });
  assert.equal((JSON.parse(await fs.readFile(path.join(dir, 'env-dump2.json'), 'utf8')) as { token: string | null }).token, 'managed-token-xyz');

  await server.envExec({
    execId: 't3',
    command: `node -e 'require("fs").writeFileSync("env-dump3.json", JSON.stringify({hasPath:!!process.env.PATH,hub:process.env.HELMX_HUB_URL??null,custom:process.env.MY_VAR??null,probe:process.env.${PROBE}??null}))'`,
    env: { MY_VAR: 'yes' },
    inheritEnv: false,
    timeout: 30,
  });
  const d3 = JSON.parse(await fs.readFile(path.join(dir, 'env-dump3.json'), 'utf8')) as { hasPath: boolean; hub: string | null; custom: string | null; probe: string | null };
  if (process.platform !== 'win32') assert.equal(d3.hasPath, false);
  assert.deepEqual([d3.probe, d3.hub, d3.custom], [null, 'http://hub:3202', 'yes']);

  const mixed = await server.envExec({ execId: 'mixed-token', command: [process.execPath, '-e', 'process.stdout.write(process.env.Helmx_Token ?? "absent")'] });
  assert.equal(mixed.ok, true);
  assert.equal(mixedOut, 'absent');
});

test.for([
  { maxOutputChunkChars: 7, text: 'AB😀CD😀E😀FG😀H', execId: 's1', timeout: 30 },
  { maxOutputChunkChars: 1, text: 'A🚀B🚀', execId: 'c1', timeout: 20 },
] as const)('onExecOutput preserves surrogate pairs at cap $maxOutputChunkChars', async ({ maxOutputChunkChars, text, execId, timeout }, t) => {
  const chunks: string[] = [];
  const { dir, server } = openEnvRpcServer(t, { maxOutputChunkChars, onExecOutput: e => chunks.push(e.text) });
  await fs.writeFile(path.join(dir, 'script.js'), `process.stdout.write(${JSON.stringify(text)})`);
  assert.equal((await server.envExec({ execId, command: 'node script.js', timeout })).ok, true);
  assert.equal(server.getActiveExecCount(), 0);
  assert.equal(chunks.join(''), text);
  assert.equal(chunks.map(c => Buffer.from(c).toString()).join(''), text);
  for (const c of chunks) assert.ok(!c.includes('\uFFFD') && c.length >= 1 && c.length <= Math.max(2, maxOutputChunkChars));
  if (maxOutputChunkChars === 7) assert.ok(chunks.length > 1 && chunks.some(c => c.length === 6));
});

test('onExecOutput callback throwing kills process tree immediately with callback_error', async (t) => {
  let captured = '';
  const { dir, server } = openEnvRpcServer(t, 'cb-err-', {
    onExecOutput: (e) => { captured += e.text; throw new Error('sink exploded'); },
  });
  await fs.writeFile(
    path.join(dir, 'holder.js'),
    "const cp=require('node:child_process');const g=cp.spawn(process.execPath,['-e','setTimeout(()=>{},55000)'],{stdio:['ignore','inherit','inherit']});g.once('error',()=>{});process.stdout.write(`GRANDCHILD_PID=${g.pid}\\n`);setTimeout(()=>{},55000);",
  );
  const start = Date.now();
  const r = await server.envExec({ execId: 'c2', command: 'node holder.js', timeout: 60 });
  assertRpcErr(r, 'callback_error', /sink exploded/);
  assert.ok(Date.now() - start < 10_000);
  assert.equal(server.getActiveExecCount(), 0);
  const gPid = Number(/GRANDCHILD_PID=(\d+)/.exec(captured)?.[1]);
  assert.ok(Number.isInteger(gPid) && gPid > 0, captured);
  await waitFor(() => !isProcessAlive(gPid), 2_000, 'grandchild killed');
  assert.equal(isProcessAlive(gPid), false);
});

test('base64 strict validation on envWriteFile/envAppendFile', async (t) => {
  const { dir, server } = openEnvRpcServer(t, 'b64-');
  assertRpcErr(await server.envWriteFile({ path: 'x.bin', content: 'QQ!Q', encoding: 'base64' }), 'invalid');
  assert.equal(await fs.stat(path.join(dir, 'x.bin')).then(() => true, () => false), false);
  assertRpcErr(await server.envWriteFile({ path: 'y.bin', content: 'QQ Q', encoding: 'base64' }), 'invalid');
  assert.equal((await server.envWriteFile({ path: 'z.bin', content: Buffer.from('ok').toString('base64'), encoding: 'base64' })).ok, true);
  assert.equal(await fs.readFile(path.join(dir, 'z.bin'), 'utf8'), 'ok');
  assert.equal((await server.envWriteFile({ path: 'e.bin', content: '', encoding: 'base64' })).ok, true);
  assertRpcErr(await server.envAppendFile({ path: 'z.bin', content: 'QQ!Q', encoding: 'base64' }), 'invalid');
});

test.for([
  { execId: 'dup', seconds: 5, timeout: 30, duplicate: 'echo hi', stop: 'abort' },
  { execId: 'd', seconds: 3, timeout: 60, duplicate: 'echo x', stop: 'dispose' },
] as const)('duplicate execId and $stop settle active commands', async ({ execId, seconds, timeout, duplicate, stop }, t) => {
  const ready = deferred<void>();
  const { server } = openEnvRpcServer(t, {
    onExecOutput: e => { if (e.execId === execId && e.text.includes('READY')) ready.resolve(); },
  });
  const slow = server.envExec({ execId, command: `echo READY && sleep ${seconds}`, timeout });
  await withTimeout(ready.promise, 5_000, `${execId} exec start`);
  assert.equal(server.getActiveExecCount(), 1);
  assertRpcErr(await server.envExec({ execId, command: duplicate, timeout }), 'invalid', /Duplicate execId/);
  if (stop === 'abort') await server.envAbortExec(execId);
  else {
    await server.dispose();
    assert.equal(server.getActiveExecCount(), 0);
  }
  assertRpcErr(await slow, 'aborted');
  assert.equal(server.getActiveExecCount(), 0);
});

test('envCleanup draining/dispose guards, LRU active-env protection, envListFiles validation, birpc events, reader closeAll & races', async (t) => {
  const { dir, server } = openEnvRpcServer(t, 'cleanup-guard-');
  server.setDraining(true);
  await assert.rejects(() => server.envCleanup!(dir), (e: { code?: string; message?: string }) => e.code === 'node_draining' && /draining/.test(e.message ?? ''));
  server.setDraining(false);
  await server.envCleanup!(dir);
  await server.dispose();
  await assert.rejects(() => server.envCleanup!(dir), /disposed/);

  const started = deferred<void>();
  const { dir: lruDir, server: lruSrv } = openEnvRpcServer(t, 'lru-active-', {
    maxCachedEnvs: 2,
    onExecOutput: (e) => { if (e.execId === 'lru-busy' && e.text.includes('READY')) started.resolve(); },
  });
  const busyDir = path.join(lruDir, 'busy'), otherA = path.join(lruDir, 'a'), otherB = path.join(lruDir, 'b');
  for (const d of [busyDir, otherA, otherB]) await fs.mkdir(d, { recursive: true });
  const slow = lruSrv.envExec({ execId: 'lru-busy', command: 'echo READY && sleep 30', cwd: busyDir, timeout: 60 });
  await withTimeout(started.promise, 5_000, 'lru-busy start');
  await lruSrv.envWriteFile({ path: 'x.txt', content: '1', cwd: otherA });
  await lruSrv.envWriteFile({ path: 'y.txt', content: '2', cwd: otherB });
  const t0 = Date.now();
  await lruSrv.envCleanup(busyDir);
  const slowRes = await slow;
  assert.ok(Date.now() - t0 < 5_000);
  if (slowRes.ok) assert.notEqual(slowRes.value.exitCode, 0);

  const listFiles = lruSrv.envListFiles as unknown as (i: unknown) => Promise<{ ok: boolean; error?: { code: string } }>;
  assertRpcErr(await listFiles(undefined), 'invalid');
  assertRpcErr(await listFiles({}), 'invalid');
  assertRpcErr(await lruSrv.envListFiles({ path: '.' }), 'not_supported');

  const socket = new EventEmitter();
  const invalidFrames: string[] = [], recA: unknown[] = [], recB: unknown[] = [];
  const events = createSocketBirpcEvents(socket, (m) => invalidFrames.push(m));
  const cbA = (d: unknown) => recA.push(d), cbB = (d: unknown) => recB.push(d);
  events.on(cbA);
  assert.equal(socket.listenerCount('message'), 1);
  socket.emit('message', Buffer.from(JSON.stringify({ a: 1 })));
  socket.emit('message', Buffer.from('not-json'));
  socket.emit('message', Buffer.from('[1,2]'));
  assert.deepEqual([recA, invalidFrames.length], [[{ a: 1 }], 2]);
  events.on(cbB);
  assert.equal(socket.listenerCount('message'), 2);
  events.off(cbA);
  assert.equal(socket.listenerCount('message'), 1);
  socket.emit('message', [Buffer.from('{"b":'), Buffer.from('2}')]);
  assert.deepEqual([recA, recB], [[{ a: 1 }], [{ b: 2 }]]);
  socket.emit('message', Buffer.from(JSON.stringify({ b: 2 })));
  assert.deepEqual([recA, recB], [[{ a: 1 }], [{ b: 2 }, { b: 2 }]]);
  events.off(cbB);
  events.off(cbA);
  assert.equal(socket.listenerCount('message'), 0);

  const registry = createReaderRegistry({ maxOpenReaders: 8, readerIdleTtlMs: 60_000, isDisposed: () => false });
  const closed: string[] = [];
  await registry.putReader({ kind: 'text', reader: { readLine: async () => ({ ok: true, value: undefined }), close: async () => { closed.push('r1-throw'); throw new Error('close boom'); } } });
  await registry.putReader({ kind: 'text', reader: { readLine: async () => ({ ok: true, value: undefined }), close: async () => { closed.push('r2-ok'); } } });
  const settled = await registry.closeAll();
  assert.deepEqual([closed.sort(), settled.map((s) => s.status), registry.getOpenReaderCount()], [['r1-throw', 'r2-ok'], ['rejected', 'fulfilled'], 0]);

  const raceDir = useTempDir(t, 'helmx-reader-race-');
  await fs.writeFile(path.join(raceDir, 'file.txt'), 'content');
  for (let i = 0; i < 20; i += 1) {
    const srv = createNodeEnvRpcServer({ defaultCwd: raceDir });
    const pending = srv.envOpenBinaryReader({ path: 'file.txt' });
    const firstClose = srv.dispose();
    assert.equal(srv.dispose(), firstClose);
    await firstClose;
    await pending;
    assert.equal(srv.getOpenReaderCount(), 0);
    assertRpcErr(await srv.envOpenBinaryReader({ path: 'file.txt' }), 'aborted');
  }
});

test('envScanTree RPC: scans nested tree in one call, respects filters/cap, skips symlinks, validates boundary', async (t) => {
  const { dir: root, server } = openEnvRpcServer(t, 'helmx-node-scan-tree-');
  for (const d of ['notes/daily', 'empty-folder/nested', 'ignored-dir', '.hidden-dir']) await fs.mkdir(path.join(root, d), { recursive: true });
  await fs.writeFile(path.join(root, 'index.md'), 'root note', 'utf8');
  await fs.writeFile(path.join(root, 'notes/daily/2026.md'), 'daily note', 'utf8');
  await fs.writeFile(path.join(root, 'notes/pic.png'), new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
  await fs.writeFile(path.join(root, 'ignored-dir/skip.md'), 'skip', 'utf8');
  await fs.writeFile(path.join(root, '.hidden-dir/secret.md'), 'hidden', 'utf8');
  await fs.symlink(path.join(root, 'index.md'), path.join(root, 'sym.md'));

  const res = await server.envScanTree({ path: root, ignoreDirs: ['ignored-dir'], extensions: ['.md'], includeDirs: true });
  assert.ok(res.ok);
  assert.deepEqual([res.value.truncated, res.value.entries.map((e) => e.relPath), res.value.dirs], [false, ['index.md', 'notes/daily/2026.md'], ['empty-folder', 'notes', 'empty-folder/nested', 'notes/daily']]);

  const capped = await server.envScanTree({ path: root, ignoreDirs: ['ignored-dir'], maxEntries: 2 });
  assert.ok(capped.ok && capped.value.truncated && capped.value.entries.length === 2);

  assertRpcErr(await server.envScanTree({ path: path.join(root, 'nope') }), 'not_found');
  assertRpcErr(await server.envScanTree({ path: path.join(root, 'index.md') }), 'not_directory');
  const rawScan = server.envScanTree as (raw: unknown) => Promise<{ ok: boolean; error?: { code: string } }>;
  for (const bad of [{ path: root, extra: true }, { path: `${root}\u0000bad` }, { path: root, maxEntries: 0 }]) {
    assertRpcErr(await rawScan(bad), 'invalid');
  }
});

test('watch RPC validates nested input, handles stop during open, duplicate ids and disposal', async t => {
  const changes: string[] = [];
  const { dir, server } = openEnvRpcServer(t, { onWatchEvent: (event) => changes.push(event.change.kind) });
  const request = { cwd: dir, watchId: 'first', targets: [{ path: '.', recursive: true }] };
  for (const bad of [
    { watchId: '../bad' }, { cwd: 'relative' }, { targets: [] }, { extra: 1 },
    { targets: [{ path: 'a\0b' }] }, { targets: [{ path: '.', recursive: 1 }] },
    { targets: [{ path: '.', exclude: { hidden: 'no' } }] },
    { targets: [{ path: '.', exclude: { names: [42] } }] },
    { targets: [{ path: '.', exclude: { unknown: true } }] },
  ]) assertRpcErr(await server.envWatchOpen({ ...request, ...bad } as never), 'invalid');
  const closing = { watchId: request.watchId };
  assertRpcErr(await server.envWatchStop({ watchId: '' }), 'invalid');
  const opening = server.envWatchOpen(request);
  const stopped = server.envWatchStop(closing);
  assertRpcErr(await opening, 'aborted');
  assert.equal((await stopped).ok, true);
  assert.equal((await server.envWatchStop(closing)).ok, true);
  assert.equal((await server.envWatchOpen(request)).ok, true);
  assertRpcErr(await server.envWatchOpen(request), 'invalid');
  await server.envCleanup(dir);
  assert.deepEqual(changes, ['failed']);
  assert.equal((await server.envWatchOpen(request)).ok, true);
  server.setDraining(true);
  assertRpcErr(await server.envWatchOpen({ ...request, watchId: 'drain' }), 'node_draining');
  assert.equal((await server.envWatchStop(closing)).ok, true);
  server.setDraining(false);
  const pending = server.envWatchOpen(request);
  await Promise.resolve();
  await server.dispose();
  assertRpcErr(await pending, 'aborted');
  assertRpcErr(await server.envWatchOpen(request), 'aborted');
});
