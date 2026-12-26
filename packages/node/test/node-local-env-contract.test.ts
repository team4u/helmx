import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';
import { useTempDir } from '@helmx/test-kit/node';
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context';
import { buildChildShellEnv as getShellEnv, type DirScanIo, getBashShellConfig, isLegacyWslBashPath, type ShellProbeIo } from '@helmx/env-io';
import { LineScanner, StreamDecoder } from '@earendil-works/pi-durable/env';
import { LocalExecutionEnv, getShellConfig } from '../src/daemon/local-env.js';
import { resolveTargetPath } from '../src/daemon/target-path.js';
import { assertRpcErr, withEnv } from './helpers/node-cli-helpers.js';

const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

test('StreamDecoder: byte-split UTF-8 parity, leading BOM stripping (split/whole), and mid-stream U+FEFF preservation', () => {
  const bytes = Buffer.from('héllo wörld Chinese 🚀 trailing', 'utf8');
  const whole = new TextDecoder('utf8').decode(bytes);
  for (let split = 0; split <= bytes.length; split++) {
    const d = new StreamDecoder();
    assert.equal(d.decode(bytes.subarray(0, split)) + d.decode(bytes.subarray(split)) + d.decode(), whole, `split=${split}`);
  }
  const bomBuf = Buffer.concat([BOM, Buffer.from('abc', 'utf8')]);
  const one = new StreamDecoder();
  assert.equal(one.decode(bomBuf) + one.decode(), 'abc');
  const split = new StreamDecoder();
  assert.equal(split.decode(bomBuf.subarray(0, 1)), '');
  assert.equal(split.decode(bomBuf.subarray(1)) + split.decode(), 'abc');
  const mid = new StreamDecoder();
  assert.equal(mid.decode(Buffer.from('a\ufeffb', 'utf8')) + mid.decode(), 'a\ufeffb');
});

test('LineScanner: byte offsets, BOM + multibyte ranges, chunk-size invariance, and RangeError validation', () => {
  const s1 = new LineScanner(1, 3);
  s1.push(Buffer.from('L0\nL1\nL2\nL3', 'utf8'));
  assert.deepEqual(s1.finish(), { newlines: 3, start: 3, end: 8, firstLineEnd: 5, lastLineStart: 6, selectedBytes: 5, firstLineBytes: 2 });

  const bytes = Buffer.concat([BOM, Buffer.from('héllo\nwörld\nChinese row\n', 'utf8')]);
  const b1 = Buffer.byteLength('héllo', 'utf8'), b2 = Buffer.byteLength('wörld', 'utf8');
  const firstLineEnd = 3 + b1, secondLineEnd = firstLineEnd + 1 + b2;
  const full = new LineScanner(0);
  full.push(bytes);
  assert.deepEqual(full.finish(), {
    newlines: 3, start: 0, end: bytes.length, firstLineEnd, lastLineStart: bytes.length,
    selectedBytes: bytes.length - 3, firstLineBytes: b1,
  });

  const from1 = new LineScanner(1);
  from1.push(bytes);
  const res1 = from1.finish();
  assert.deepEqual(res1, {
    newlines: 3, start: secondLineEnd - b2, end: bytes.length, firstLineEnd: secondLineEnd,
    lastLineStart: bytes.length, selectedBytes: bytes.length - (secondLineEnd - b2), firstLineBytes: b2,
  });

  const bytewise = new LineScanner(1);
  for (const byte of bytes) bytewise.push(Buffer.from([byte]));
  assert.deepEqual(bytewise.finish(), res1);

  for (const args of [[-1], [2, 2], [0.5], [0, 1.5]] as const) {
    assert.throws(() => new LineScanner(args[0], args[1]), RangeError);
  }
});

test('shell probing: legacy WSL detection, custom shell validation, host default, and win32 WSL hijack guard', async () => {
  withEnv({ SystemRoot: 'C:\\Windows' }, () => {
    for (const p of ['C:\\Windows\\System32\\bash.exe', 'C:\\Windows\\Sysnative\\bash.exe']) {
      assert.equal(isLegacyWslBashPath(p), true);
      assert.deepEqual(getBashShellConfig(p), { shell: p, args: ['-s'], commandTransport: 'stdin' });
    }
    assert.equal(isLegacyWslBashPath('c:\\windows\\SYSTEM32\\bash.exe'), true);
    const gitBash = 'C:\\Program Files\\Git\\bin\\bash.exe';
    assert.equal(isLegacyWslBashPath(gitBash), false);
    assert.deepEqual(getBashShellConfig(gitBash), { shell: gitBash, args: ['-c'], commandTransport: 'argv' });
    assert.equal(isLegacyWslBashPath('C:\\Windows\\System32\\wsl.exe'), false);
  });
  withEnv({ SystemRoot: 'D:\\Win' }, () => assert.equal(isLegacyWslBashPath('C:\\Windows\\System32\\bash.exe'), false));
  withEnv({ SystemRoot: '\\\\srv\\share' }, () => assert.equal(isLegacyWslBashPath('C:\\Windows\\System32\\bash.exe'), false));
  withEnv({ SystemRoot: undefined }, () => {
    assert.equal(isLegacyWslBashPath('c:\\windows\\system32\\bash.exe'), true);
    assert.equal(isLegacyWslBashPath('C:\\Windows\\Sysnative\\bash.exe'), true);
    assert.equal(isLegacyWslBashPath('C:\\Program Files\\Git\\bin\\bash.exe'), false);
  });

  const missing = '/nonexistent/helmx-contract/bash';
  const rej = await getShellConfig(missing);
  assertRpcErr(rej, 'shell_unavailable');
  if (!rej.ok) assert.equal(rej.error.message, `Custom shell path not found: ${missing}`);

  const existing = existsSync('/bin/sh') ? '/bin/sh' : process.execPath;
  assert.deepEqual(await getShellConfig(existing), { ok: true, value: { shell: existing, args: ['-c'], commandTransport: 'argv' } });
  if (process.platform === 'win32') assertRpcErr(await getShellConfig('/bin/sh'), 'shell_unavailable');

  const def = await getShellConfig(undefined);
  assert.equal(def.ok, true);
  if (def.ok) {
    if (existsSync('/bin/bash')) assert.deepEqual(def.value, { shell: '/bin/bash', args: ['-c'], commandTransport: 'argv' });
    else assert.ok(def.value.shell.length > 0 && def.value.commandTransport === 'argv');
  }

  const wslOnlyIo: ShellProbeIo = {
    platform: 'win32',
    env: { SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)', LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local', USERPROFILE: 'C:\\Users\\me' },
    homedir: () => 'C:\\Users\\me',
    pathExists: async (p) => p.toLowerCase() === 'c:\\windows\\system32\\bash.exe',
    realpath: async () => null,
    execProbe: async (_c, args) => (args[0] === 'bash.exe' ? { stdout: 'C:\\Windows\\System32\\bash.exe\r\n', status: 0 } : { stdout: '', status: 1 }),
  };
  assertRpcErr(await new LocalExecutionEnv({ cwd: os.tmpdir(), shellProbeIo: wslOnlyIo }).exec('echo hi', undefined), 'shell_unavailable', /Skipped WSL launcher\(s\)/);

  const hostShell = process.platform === 'win32' ? await getShellConfig(undefined) : undefined;
  const fallbackShell = hostShell?.ok ? hostShell.value.shell : existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';
  const fallbackIo: ShellProbeIo = {
    ...wslOnlyIo,
    pathExists: async (p) => p === fallbackShell || p.toLowerCase() === 'c:\\windows\\system32\\bash.exe',
    execProbe: async (_c, args) => (args[0] === 'bash.exe' ? { stdout: `C:\\Windows\\System32\\bash.exe\r\n${fallbackShell}\r\n`, status: 0 } : { stdout: '', status: 1 }),
  };
  let out = '';
  assert.deepEqual(await new LocalExecutionEnv({ cwd: os.tmpdir(), shellProbeIo: fallbackIo }).exec('printf ok', { onOutput: (t) => { out += t; } }), { ok: true, value: { exitCode: 0 } });
  assert.equal(out, 'ok');
});

test('exec exit semantics: shell/argv exit codes, empty argv, signal exit 137, timeout, pre-abort, and output spill', async (t) => {
  const dir = useTempDir(t, 'helmx-spill-');
  const env = new LocalExecutionEnv({ cwd: dir });
  assert.deepEqual(await env.exec('exit 42', undefined), { ok: true, value: { exitCode: 42 } });
  assert.deepEqual(await env.exec(['sh', '-c', 'exit 7'], undefined), { ok: true, value: { exitCode: 7 } });
  const empty = await env.exec([], undefined);
  assertRpcErr(empty, 'spawn_error', /^Empty argv: no program to run$/);

  if (process.platform !== 'win32') {
    const killed = await env.exec('kill -9 $$', undefined);
    assert.ok(killed.ok && killed.value.exitCode === 137);
  }

  const ac = new AbortController();
  ac.abort();
  const ab = await env.exec('echo late', undefined, ac.signal);
  assertRpcErr(ab, 'aborted', /^aborted$/);

  const big = await env.exec("node -e \"process.stdout.write('a'.repeat(200000))\"", { spill: { afterBytes: 4096, afterLines: 10 } });
  assert.ok(big.ok && big.value.exitCode === 0 && big.value.spillPath !== undefined);
  assert.equal(await fs.readFile(big.value.spillPath!, 'utf8'), 'a'.repeat(200000));
  assert.deepEqual(await env.exec("node -e \"process.stdout.write('a'.repeat(100))\"", { spill: { afterBytes: 4096, afterLines: 10 } }), { ok: true, value: { exitCode: 0 } });

  const timed = await env.exec("node -e \"process.stdout.write('x'.repeat(200000))\"; sleep 5", { timeout: 1, spill: { afterBytes: 1024, afterLines: 10 } });
  assertRpcErr(timed, 'timeout', /^timeout:1$/);
  if (!timed.ok) {
    assert.ok(timed.error.spillPath !== undefined);
    assert.equal(await fs.readFile(timed.error.spillPath!, 'utf8'), 'x'.repeat(200000));
  }
});

test('LocalExecutionEnv: listDir/openDirReader skip EINVAL/EACCES, writeFile mode/symlinks/errors, openBinaryReader noFollow', async (t) => {
  const dir = useTempDir(t, 'helmx-local-env-fs-');
  await fs.mkdir(path.join(dir, 'alpha'));
  await fs.mkdir(path.join(dir, 'locked'));
  await fs.writeFile(path.join(dir, 'DumpStack.log.tmp'), '', 'utf8');
  const errno = (code: string, target: string): NodeJS.ErrnoException => Object.assign(new Error(`${code}: lstat '${target}'`), { code, path: target });
  const dirScanIo: DirScanIo = {
    opendir: (p) => fs.opendir(p),
    readdir: (p) => fs.readdir(p, { withFileTypes: true }),
    lstat: async (p) => {
      const n = path.basename(p);
      if (n === 'DumpStack.log.tmp') throw errno('EINVAL', p);
      if (n === 'locked') throw errno('EACCES', p);
      return fs.lstat(p);
    },
  };
  const env = new LocalExecutionEnv({ cwd: dir, dirScanIo });
  const listed = await env.listDir(dir);
  assert.ok(listed.ok);
  assert.deepEqual(listed.value.map((e) => [e.name, e.kind, e.path]), [['alpha', 'directory', path.join(dir, 'alpha')]]);

  const opened = await env.openDirReader(dir);
  assert.ok(opened.ok);
  const names: string[] = [];
  for (let done = false; !done;) {
    const page = await opened.value.next(1, BACKGROUND_CONTEXT);
    assert.ok(page.ok);
    names.push(...page.value.entries.map((e) => e.name));
    done = page.value.done;
  }
  await opened.value.close(BACKGROUND_CONTEXT);
  assert.deepEqual(names, ['alpha']);

  const miss = await env.openDirReader(path.join(dir, 'missing'));
  assertRpcErr(miss, 'not_found');
  if (!miss.ok) assert.equal(miss.error.path, path.join(dir, 'missing'));
  assertRpcErr(await env.listDir(path.join(dir, 'DumpStack.log.tmp')), 'not_directory');

  const ac = new AbortController();
  ac.abort();
  assertRpcErr(await env.openDirReader(dir, ac.signal), 'aborted');
  const reopened = await env.openDirReader(dir);
  assert.ok(reopened.ok);
  assertRpcErr(await reopened.value.next(1, withAbortSignal(ac.signal, BACKGROUND_CONTEXT)), 'aborted');
  await reopened.value.close(BACKGROUND_CONTEXT);

  assert.equal((await env.writeFile('nested/out.txt', 'v1')).ok, true);
  assert.equal(await fs.readFile(path.join(dir, 'nested', 'out.txt'), 'utf8'), 'v1');
  if (process.platform !== 'win32') {
    const script = path.join(dir, 'run.sh');
    await fs.writeFile(script, '#!/bin/sh\necho 1\n', 'utf8');
    await fs.chmod(script, 0o755);
    assert.equal((await env.writeFile('run.sh', '#!/bin/sh\necho 2\n')).ok, true);
    assert.equal((await fs.stat(script)).mode & 0o777, 0o755);

    const target = path.join(dir, 'dangling-target.txt'), link = path.join(dir, 'dangling-link.txt');
    await fs.symlink(target, link);
    assert.equal((await env.writeFile('dangling-link.txt', 'via-link')).ok, true);
    assert.equal((await fs.lstat(link)).isSymbolicLink(), true);
    assert.equal(await fs.readFile(target, 'utf8'), 'via-link');
    assertRpcErr(await env.openBinaryReader('dangling-link.txt', { noFollow: true }), 'invalid');

    const loopA = path.join(dir, 'loop-a'), loopB = path.join(dir, 'loop-b');
    await fs.symlink(loopB, loopA);
    await fs.symlink(loopA, loopB);
    assertRpcErr(await env.writeFile('loop-a', 'cycle'), 'invalid');
  }
  await fs.mkdir(path.join(dir, 'as-dir'));
  assertRpcErr(await env.writeFile('as-dir', 'nope'), 'is_directory');
  assertRpcErr(await env.writeFile('aborted.txt', 'nope', ac.signal), 'aborted', /^aborted$/);
  assert.equal(existsSync(path.join(dir, 'aborted.txt')), false);
});

test('getShellEnv: win32 PATH deduplication and unsetEnv baseline pruning across POSIX/win32', () => {
  withEnv({ PATH: undefined, Path: 'C:\\Windows\\System32' }, () => {
    const fromBase = getShellEnv({ PATH: 'C:\\helmx\\bin;C:\\Windows\\System32' }, undefined, true, 'win32');
    assert.deepEqual(Object.keys(fromBase).filter((k) => k.toUpperCase() === 'PATH'), ['PATH']);
    assert.equal(fromBase['PATH'], 'C:\\helmx\\bin;C:\\Windows\\System32');
    const merged = getShellEnv({ PATH: 'C:\\helmx\\bin;C:\\Windows\\System32' }, { Path: 'C:\\custom;C:\\helmx\\bin;C:\\Windows\\System32' }, true, 'win32');
    assert.deepEqual(Object.keys(merged).filter((k) => k.toUpperCase() === 'PATH'), ['Path']);
    assert.equal(merged['Path'], 'C:\\custom;C:\\helmx\\bin;C:\\Windows\\System32');
  });

  const upper = 'HELMX_TEST_GETSHELLENV_UNSET_UPPER', lower = 'helmx_test_getshellenv_unset_upper';
  const glob = 'HELMX_TEST_GETSHELLENV_GLOB_A', other = 'HELMX_TEST_GETSHELLENV_OTHER';
  const overrides: Record<string, string | undefined> = { [upper]: 'host-upper', [glob]: 'host-glob', [other]: 'host-other', HELMX_EXECUTION_SCOPE: 'leak' };
  if (process.platform !== 'win32') overrides[lower] = 'host-lower';
  const pick = (env: Record<string, string>, key: string) => {
    const k = Object.keys(env).find((x) => (process.platform === 'win32' ? x.toUpperCase() === key.toUpperCase() : x === key));
    return k === undefined ? null : env[k]!;
  };
  withEnv(overrides, () => {
    const posix = getShellEnv({ HELMX_HUB_URL: 'http://hub' }, { [upper]: 'explicit', EXTRA: '1' }, true, 'linux', { unsetEnv: [upper, 'HELMX_TEST_GETSHELLENV_GLOB_*'] });
    assert.deepEqual(
      [pick(posix, upper), pick(posix, lower), pick(posix, glob), pick(posix, other), pick(posix, 'HELMX_HUB_URL'), pick(posix, 'EXTRA')],
      ['explicit', process.platform === 'win32' ? 'explicit' : 'host-lower', null, 'host-other', 'http://hub', '1'],
    );
    const win = getShellEnv(undefined, undefined, true, 'win32', { unsetEnv: [lower, 'HELMX_TEST_GETSHELLENV_GLOB_*'] });
    assert.deepEqual([pick(win, upper), pick(win, lower), pick(win, glob), pick(win, other)], [null, null, null, 'host-other']);
    const untouched = getShellEnv(undefined, undefined, true, 'linux');
    assert.deepEqual([pick(untouched, upper), pick(untouched, glob)], ['host-upper', 'host-glob']);
    const contract = getShellEnv({ [glob]: 'from-base' }, undefined, true, 'linux', { unsetEnv: ['HELMX_TEST_GETSHELLENV_GLOB_*', 'HELMX_EXECUTION_SCOPE'] });
    assert.deepEqual([pick(contract, glob), pick(contract, 'HELMX_EXECUTION_SCOPE')], ['from-base', null]);
  });
});

test('resolveTargetPath & LocalExecutionEnv win32/posix path resolution and exec diagnostics', async () => {
  for (const [cwd, input, plat, expected] of [
    ['/home/proj', '/mnt/d/proj/x.ts', 'win32', 'D:\\proj\\x.ts'],
    ['/home/proj', '/mnt/c/Users/alice', 'win32', 'C:\\Users\\alice'],
    ['/home/proj', '/mnt/z/', 'win32', 'Z:\\'],
    ['/home/proj', '/mnt/d//a/./b/', 'win32', 'D:\\a\\b'],
    ['/home/proj', '/d/proj/x.ts', 'win32', 'D:\\proj\\x.ts'],
    ['/home/proj', '/C/x', 'win32', 'C:\\x'],
    ['/home/proj', 'c:\\Users\\a\\.', 'win32', 'C:\\Users\\a'],
    ['/home/proj', 'D:/proj/x.ts', 'win32', 'D:\\proj\\x.ts'],
    ['/home/proj', '//srv/share/x', 'win32', '\\\\srv\\share\\x'],
    ['/home/proj', '\\\\srv\\share\\x\\..\\y', 'win32', '\\\\srv\\share\\y'],
    ['/mnt/d/proj', 'src/main.ts', 'win32', 'D:\\proj\\src\\main.ts'],
    ['/d/proj', '../out/x', 'win32', 'D:\\out\\x'],
    ['D:\\proj', 'src\\main.ts', 'win32', 'D:\\proj\\src\\main.ts'],
    ['/home/proj', '/mnt/d/proj/x.ts', 'posix', '/mnt/d/proj/x.ts'],
    ['/home/proj', '/d/x', 'posix', '/d/x'],
    ['/home/proj', 'src/main.ts', 'posix', '/home/proj/src/main.ts'],
    ['/home/proj', '/home/user', 'posix', '/home/user'],
  ] as const) assert.deepEqual(resolveTargetPath(cwd, input, plat), { ok: true, value: expected });

  for (const p of ['/home/user', '/tmp/x', '/', '/mnt', '/mnt/cd/x', '/d/..']) {
    const r = resolveTargetPath('/mnt/d/proj', p, 'win32');
    assertRpcErr(r, 'invalid');
    if (!r.ok) assert.ok(r.error.message.includes(p) && r.error.path === p);
  }

  const wEnv = new LocalExecutionEnv({ cwd: '/mnt/d/proj', platform: 'win32' });
  for (const [p, exp] of [['/mnt/d/proj/src/x.ts', 'D:\\proj\\src\\x.ts'], ['/d/x.ts', 'D:\\x.ts'], ['c:\\Users\\a', 'C:\\Users\\a'], ['rel/x.ts', 'D:\\proj\\rel\\x.ts'], ['//srv/share/x', '\\\\srv\\share\\x']] as const) {
    assert.deepEqual(await wEnv.absolutePath(p), { ok: true, value: exp });
  }
  const rRead = await wEnv.withResolvedPath('/home/user/secret.txt', (p, ops) => ops.readTextFile(p, BACKGROUND_CONTEXT));
  assertRpcErr(rRead, 'invalid');
  if (!rRead.ok) assert.ok(rRead.error.message.includes('/home/user/secret.txt'));
  assertRpcErr(await wEnv.withResolvedPath('/tmp', (p, ops) => ops.fileInfo(p, BACKGROUND_CONTEXT)), 'invalid');
  assertRpcErr(await wEnv.listDir('/tmp'), 'invalid');
  assertRpcErr(await wEnv.writeFile('/tmp/x', 'nope'), 'invalid');

  const pEnv = new LocalExecutionEnv({ cwd: '/home/proj', platform: 'posix' });
  for (const [p, exp] of [['/mnt/d/proj/x.ts', '/mnt/d/proj/x.ts'], ['src/main.ts', '/home/proj/src/main.ts'], ['/home/user/x', '/home/user/x']] as const) {
    assert.deepEqual(await pEnv.absolutePath(p), { ok: true, value: exp });
  }

  const eUnmap = await wEnv.exec('true', { cwd: '/home/user' });
  assertRpcErr(eUnmap, 'spawn_error', /cannot determine a Windows drive correspondence/);
  if (!eUnmap.ok) assert.ok(eUnmap.error.message.includes('/home/user'));

  for (const res of [
    await wEnv.exec('true', { cwd: '/mnt/q/definitely-missing' }),
    await new LocalExecutionEnv({ cwd: '/mnt/q/definitely-missing', platform: 'win32' }).exec('true', undefined),
  ]) {
    assertRpcErr(res, 'spawn_error');
    if (!res.ok) assert.ok(res.error.message.includes('Q:\\definitely-missing') && res.error.message.includes('/mnt/q/definitely-missing'));
  }
});
