/**
 * `local-env` contract tests locking key behavioral invariants inherited from
 * `@earendil-works/pi-durable` (`NodeExecutionEnv`, `StreamDecoder`, `LineScanner`)
 * and `@helmx/env-io` shell probing — asserting observable outputs and exit semantics:
 *
 * - `StreamDecoder`: arbitrary chunk boundaries decode identically byte-for-byte to a single
 *   chunk, and leading UTF-8 BOM is stripped once even when split across chunks;
 * - `LineScanner`: `LineScan` offsets cover raw bytes including BOM while decoded counts
 *   exclude leading BOM, results are invariant to chunk size, and invalid ranges throw `RangeError`;
 * - Shell probing: legacy WSL launchers (`System32`/`Sysnative`) send commands via stdin
 *   (`args: ['-s']`), standard bash uses argv (`args: ['-c']`), and missing custom shells
 *   explicitly return `shell_unavailable`;
 * - `exec` exit semantics: normal exit codes pass through, signal kills map to `128 + signo`,
 *   timeout errors follow `timeout:<seconds>`, and pre-aborted signals yield `aborted`;
 * - Spill backpressure: oversized output is preserved in full via `spillPath` (including on
 *   timeout), whereas within-threshold output creates no spill file;
 * - Directory enumeration: `listDir` / `openDirReader` skip entries whose metadata cannot be read
 *   (`EINVAL` on Windows `C:\DumpStack.log.tmp`, `EACCES`) instead of failing the whole listing as the
 *   SDK reader does, while open failures keep their `FileError` codes and aborts stay `aborted`.
 */

import { test } from 'vitest';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { useTempDir } from '@helmx/test-kit/node';

import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context';
import { type DirScanIo, getBashShellConfig, isLegacyWslBashPath, type ShellProbeIo } from '@helmx/env-io';
import { LineScanner, StreamDecoder } from '@earendil-works/pi-durable/env';
import { LocalExecutionEnv, getShellConfig, getShellEnv } from '../src/daemon/local-env.js';

const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

// ---------------------------------------------------------------------------
// StreamDecoder (delegated to @earendil-works/pi-durable/env)
// ---------------------------------------------------------------------------

test('StreamDecoder matches single-shot UTF-8 decoding across every byte split point', () => {
  const text = 'héllo wörld Chinese 🚀 trailing';
  const bytes = Buffer.from(text, 'utf8');
  const whole = new TextDecoder('utf8').decode(bytes);
  for (let split = 0; split <= bytes.length; split++) {
    const decoder = new StreamDecoder();
    const out = decoder.decode(bytes.subarray(0, split)) + decoder.decode(bytes.subarray(split)) + decoder.decode();
    assert.equal(out, whole, `split=${split}`);
  }
});

test('StreamDecoder strips leading BOM once even when split across chunks and preserves mid-stream U+FEFF', () => {
  const body = 'abc';
  const whole = Buffer.concat([BOM, Buffer.from(body, 'utf8')]);
  // Whole buffer in one chunk
  const one = new StreamDecoder();
  assert.equal(one.decode(whole) + one.decode(), body);
  // Split BOM: first chunk holds only 0xEF (decodes empty, not started), second completes BOM and strips it
  const split = new StreamDecoder();
  assert.equal(split.decode(whole.subarray(0, 1)), '');
  assert.equal(split.decode(whole.subarray(1)) + split.decode(), body);
  // Mid-stream U+FEFF is not a BOM and must pass through unchanged
  const mid = new StreamDecoder();
  const midBytes = Buffer.from('a\ufeffb', 'utf8');
  assert.equal(mid.decode(midBytes) + mid.decode(), 'a\ufeffb');
});

// ---------------------------------------------------------------------------
// LineScanner (delegated to @earendil-works/pi-durable/env)
// ---------------------------------------------------------------------------

test('LineScanner line-range byte offsets (start/end/firstLineEnd/lastLineStart)', () => {
  // Pure ASCII so byte offsets are straightforward: "L0\nL1\nL2\nL3" without trailing newline.
  const scanner = new LineScanner(1, 3);
  scanner.push(Buffer.from('L0\nL1\nL2\nL3', 'utf8'));
  assert.deepEqual(scanner.finish(), {
    newlines: 3,
    start: 3, // Start of line 1 ('L' in L1)
    end: 8, // End offset before newline on line 2
    firstLineEnd: 5, // End offset before newline on line 1
    lastLineStart: 6, // Start of line 2 (endLine - 1)
    selectedBytes: 5, // "L1\nL2"
    firstLineBytes: 2, // "L1"
  });
});

test('LineScanner: full-range scan with BOM + multibyte content reports raw byte offsets and decoded byte counts', () => {
  const text = 'héllo\nwörld\nChinese row\n';
  const bytes = Buffer.concat([BOM, Buffer.from(text, 'utf8')]);
  const bomOffset = 3;
  const line1 = 'héllo';
  const line2 = 'wörld';
  const firstLineEnd = bomOffset + Buffer.byteLength(line1, 'utf8'); // 9
  const secondLineEnd = firstLineEnd + 1 + Buffer.byteLength(line2, 'utf8'); // 16
  const scanner = new LineScanner(0);
  scanner.push(bytes);
  // Offsets are raw file byte positions (including BOM), while decoded sizes (`selectedBytes`,
  // `firstLineBytes`) exclude the leading BOM to match `new TextDecoder().decode(file)`.
  assert.deepEqual(scanner.finish(), {
    newlines: 3,
    start: 0,
    end: bytes.length, // no endLine specified: ends at EOF
    firstLineEnd,
    lastLineStart: bytes.length, // endLine=∞ with trailing newline: falls back to offset after last newline (EOF)
    selectedBytes: bytes.length - bomOffset, // decoded text without leading BOM
    firstLineBytes: Buffer.byteLength(line1, 'utf8'), // decoded first line without leading BOM
  });
  // Sub-range [1, ∞): BOM is outside the selection, so decoded size matches raw span.
  const fromLine1 = new LineScanner(1);
  fromLine1.push(bytes);
  assert.deepEqual(fromLine1.finish(), {
    newlines: 3,
    start: secondLineEnd - Buffer.byteLength(line2, 'utf8'), // line 1 start = 10
    end: bytes.length,
    firstLineEnd: secondLineEnd,
    lastLineStart: bytes.length, // same fallback to EOF after trailing newline
    selectedBytes: bytes.length - (secondLineEnd - Buffer.byteLength(line2, 'utf8')),
    firstLineBytes: Buffer.byteLength(line2, 'utf8'),
  });
});

test('LineScanner gives identical results for byte-by-byte vs single-chunk input', () => {
  const bytes = Buffer.concat([BOM, Buffer.from('héllo\nwörld\nChinese row\n', 'utf8')]);
  const oneShot = new LineScanner(1);
  oneShot.push(bytes);
  const bytewise = new LineScanner(1);
  for (const byte of bytes) bytewise.push(Buffer.from([byte]));
  assert.deepEqual(bytewise.finish(), oneShot.finish());
});

test('LineScanner throws RangeError on invalid line ranges', () => {
  assert.throws(() => new LineScanner(-1), RangeError);
  assert.throws(() => new LineScanner(2, 2), RangeError); // endLine must exceed startLine
  assert.throws(() => new LineScanner(0.5), RangeError);
  assert.throws(() => new LineScanner(0, 1.5), RangeError);
});

// ---------------------------------------------------------------------------
// Shell probing (delegated to @helmx/env-io)
// ---------------------------------------------------------------------------

const withSystemRoot = (value: string | undefined, fn: () => void): void => {
  const saved = process.env['SystemRoot'];
  try {
    if (value === undefined) delete process.env['SystemRoot'];
    else process.env['SystemRoot'] = value;
    fn();
  } finally {
    if (saved === undefined) delete process.env['SystemRoot'];
    else process.env['SystemRoot'] = saved;
  }
};

test('shell probe: System32/Sysnative bash launchers under SystemRoot pass commands via stdin', () => {
  withSystemRoot('C:\\Windows', () => {
    for (const legacy of ['C:\\Windows\\System32\\bash.exe', 'C:\\Windows\\Sysnative\\bash.exe']) {
      assert.equal(isLegacyWslBashPath(legacy), true, legacy);
      assert.deepEqual(
        getBashShellConfig(legacy),
        { shell: legacy, args: ['-s'], commandTransport: 'stdin' },
      );
    }
    // Still matched after case and separator normalization
    assert.equal(isLegacyWslBashPath('c:\\windows\\SYSTEM32\\bash.exe'), true);
  });
});

test('shell probe: Git Bash and other paths pass commands via argv (args [-c])', () => {
  withSystemRoot('C:\\Windows', () => {
    const gitBash = 'C:\\Program Files\\Git\\bin\\bash.exe';
    assert.equal(isLegacyWslBashPath(gitBash), false);
    assert.deepEqual(getBashShellConfig(gitBash), { shell: gitBash, args: ['-c'], commandTransport: 'argv' });
    // Non-bash.exe executables under System32 are not treated as legacy WSL bash launchers
    assert.equal(isLegacyWslBashPath('C:\\Windows\\System32\\wsl.exe'), false);
  });
  // SystemRoot pointing elsewhere: C:\Windows\... is no longer treated as SystemRoot launcher
  withSystemRoot('D:\\Win', () => {
    assert.equal(isLegacyWslBashPath('C:\\Windows\\System32\\bash.exe'), false);
  });
  // Non-drive-letter SystemRoot (UNC): explicitly does not match without guessing
  withSystemRoot('\\\\srv\\share', () => {
    assert.equal(isLegacyWslBashPath('C:\\Windows\\System32\\bash.exe'), false);
  });
});

test('shell probe: falls back to conventional regex when SystemRoot is unset', () => {
  withSystemRoot(undefined, () => {
    assert.equal(isLegacyWslBashPath('c:\\windows\\system32\\bash.exe'), true);
    assert.equal(isLegacyWslBashPath('C:\\Windows\\Sysnative\\bash.exe'), true);
    assert.equal(isLegacyWslBashPath('C:\\Program Files\\Git\\bin\\bash.exe'), false);
  });
});

test('shell probe: missing custom shell explicitly returns shell_unavailable; existing one uses argv', async () => {
  const missing = '/nonexistent/helmx-contract/bash';
  const rejected = await getShellConfig(missing);
  assert.equal(rejected.ok, false);
  if (!rejected.ok) {
    assert.equal(rejected.error.code, 'shell_unavailable');
    assert.equal(rejected.error.message, `Custom shell path not found: ${missing}`);
  }
  // The existing path must really exist on this host (`/bin/sh` does not exist on Windows, where the
  // same explicit path check must keep returning shell_unavailable rather than pretending success).
  const existing = existsSync('/bin/sh') ? '/bin/sh' : process.execPath;
  const sh = await getShellConfig(existing);
  assert.deepEqual(sh, { ok: true, value: { shell: existing, args: ['-c'], commandTransport: 'argv' } });
  if (process.platform === 'win32') {
    const noPosixShell = await getShellConfig('/bin/sh');
    assert.deepEqual(
      { ok: noPosixShell.ok, code: noPosixShell.ok ? undefined : noPosixShell.error.code },
      { ok: false, code: 'shell_unavailable' },
      'Windows host without /bin/sh: explicit shell_unavailable (never a fabricated fallback)',
    );
  }
});

test('shell probe: host default prefers /bin/bash and falls back to PATH and sh', async () => {
  const config = await getShellConfig(undefined);
  assert.equal(config.ok, true);
  if (!config.ok) return;
  if (existsSync('/bin/bash')) {
    assert.deepEqual(config.value, { shell: '/bin/bash', args: ['-c'], commandTransport: 'argv' });
  } else {
    // End of fallback chain is sh -c (argv transport)
    assert.ok(config.value.shell.length > 0);
    assert.equal(config.value.commandTransport, 'argv');
  }
});

// ---------------------------------------------------------------------------
// exec exit semantics (delegated to @earendil-works/pi-durable NodeExecutionEnv)
// ---------------------------------------------------------------------------

test('exec exit semantics: passes through exit codes and executes argv arrays without shell', async () => {
  const env = new LocalExecutionEnv({ cwd: os.tmpdir() });
  const viaShell = await env.exec('exit 42', undefined);
  assert.deepEqual(viaShell, { ok: true, value: { exitCode: 42 } });
  const viaArgv = await env.exec(['sh', '-c', 'exit 7'], undefined);
  assert.deepEqual(viaArgv, { ok: true, value: { exitCode: 7 } });
  const emptyArgv = await env.exec([], undefined);
  assert.equal(emptyArgv.ok, false);
  if (!emptyArgv.ok) {
    assert.equal(emptyArgv.error.code, 'spawn_error');
    assert.equal(emptyArgv.error.message, 'Empty argv: no program to run');
  }
});

test('exec exit semantics: signal-killed processes map to 128 + signal number (SIGKILL -> 137)', async (t) => {
  // Windows has no POSIX signals: `kill -9 $$` ends the shell via TerminateProcess and Node reports the raw
  // Windows exit code (no `signal`), so the 128 + signo mapping cannot be observed there.
  if (process.platform === 'win32') t.skip('POSIX signal exit semantics (128 + signo); Windows terminates without a signal');
  const env = new LocalExecutionEnv({ cwd: os.tmpdir() });
  const result = await env.exec('kill -9 $$', undefined);
  assert.ok(result.ok);
  if (result.ok) assert.equal(result.value.exitCode, 137);
});

test('exec exit semantics: timeout error message matches timeout:<seconds> and pre-aborted signals yield aborted', async () => {
  const env = new LocalExecutionEnv({ cwd: os.tmpdir() });
  const timedOut = await env.exec('sleep 5', { timeout: 1 });
  assert.equal(timedOut.ok, false);
  if (!timedOut.ok) {
    assert.equal(timedOut.error.code, 'timeout');
    assert.equal(timedOut.error.message, 'timeout:1');
  }
  const controller = new AbortController();
  controller.abort();
  const aborted = await env.exec('echo late', undefined, controller.signal);
  assert.deepEqual(
    { ok: aborted.ok, code: aborted.ok ? undefined : aborted.error.code, message: aborted.ok ? undefined : aborted.error.message },
    { ok: false, code: 'aborted', message: 'aborted' },
  );
});

// ---------------------------------------------------------------------------
// Output spill backpressure (delegated to pi-durable: full output preserved past threshold)
// ---------------------------------------------------------------------------

test('spill: oversized output is preserved in full via spillPath while small output produces no spill file', async (t) => {
  const workdir = useTempDir(t, 'helmx-spill-');
  const env = new LocalExecutionEnv({ cwd: workdir });
  const big = await env.exec("node -e \"process.stdout.write('a'.repeat(200000))\"", {
    spill: { afterBytes: 4096, afterLines: 10 },
  });
  assert.ok(big.ok);
  if (big.ok) {
    assert.equal(big.value.exitCode, 0);
    assert.ok(big.value.spillPath !== undefined, 'output over threshold must produce a spill file');
    if (big.value.spillPath !== undefined) {
      assert.equal(await fs.readFile(big.value.spillPath, 'utf8'), 'a'.repeat(200000));
    }
  }
  const small = await env.exec("node -e \"process.stdout.write('a'.repeat(100))\"", {
    spill: { afterBytes: 4096, afterLines: 10 },
  });
  assert.deepEqual(small, { ok: true, value: { exitCode: 0 } });
});

test('spill: timed-out commands still preserve full output in spillPath', async (t) => {
  const workdir = useTempDir(t, 'helmx-spill-timeout-');
  const env = new LocalExecutionEnv({ cwd: workdir });
  const result = await env.exec("node -e \"process.stdout.write('x'.repeat(200000))\"; sleep 5", {
    timeout: 1,
    spill: { afterBytes: 1024, afterLines: 10 },
  });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error.code, 'timeout');
    assert.equal(result.error.message, 'timeout:1');
    assert.ok(result.error.spillPath !== undefined, 'timeout result must carry spillPath');
    if (result.error.spillPath !== undefined) {
      assert.equal(await fs.readFile(result.error.spillPath, 'utf8'), 'x'.repeat(200000));
    }
  }
});

// ---------------------------------------------------------------------------
// Windows WSL hijack protection and case-safe getShellEnv
// ---------------------------------------------------------------------------

test('LocalExecutionEnv: simulated win32 with only System32\\bash.exe returns shell_unavailable and skips WSL to run fallback shell', async () => {
  const wslOnlyIo: ShellProbeIo = {
    platform: 'win32',
    env: {
      SystemRoot: 'C:\\Windows',
      ProgramFiles: 'C:\\Program Files',
      'ProgramFiles(x86)': 'C:\\Program Files (x86)',
      LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local',
      USERPROFILE: 'C:\\Users\\me',
    },
    homedir: () => 'C:\\Users\\me',
    pathExists: async (p) => p.toLowerCase() === 'c:\\windows\\system32\\bash.exe',
    realpath: async () => null,
    execProbe: async (_cmd, args) =>
      args[0] === 'bash.exe'
        ? { stdout: 'C:\\Windows\\System32\\bash.exe\r\n', status: 0 }
        : { stdout: '', status: 1 },
  };
  const blockedEnv = new LocalExecutionEnv({ cwd: os.tmpdir(), shellProbeIo: wslOnlyIo });
  const blocked = await blockedEnv.exec('echo hi', undefined);
  assert.equal(blocked.ok, false);
  if (!blocked.ok) {
    assert.equal(blocked.error.code, 'shell_unavailable');
    assert.match(blocked.error.message, /Skipped WSL launcher\(s\)/);
  }

  // The "fallback shell" is spawned for real by the second half, so it must exist on this host:
  // `/bin/bash` (or `/bin/sh`) on POSIX, the probed Git Bash on Windows (the simulated probe only
  // decides *which* existing shell is picked; it never fabricates one).
  const hostShell = process.platform === 'win32' ? await getShellConfig(undefined) : undefined;
  assert.ok(hostShell === undefined || hostShell.ok, 'Windows host needs a real bash for the fallback half');
  const fallbackShell =
    hostShell !== undefined && hostShell.ok ? hostShell.value.shell : existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';
  const fallbackIo: ShellProbeIo = {
    ...wslOnlyIo,
    pathExists: async (p) => p === fallbackShell || p.toLowerCase() === 'c:\\windows\\system32\\bash.exe',
    execProbe: async (_cmd, args) =>
      args[0] === 'bash.exe'
        ? { stdout: `C:\\Windows\\System32\\bash.exe\r\n${fallbackShell}\r\n`, status: 0 }
        : { stdout: '', status: 1 },
  };
  const okEnv = new LocalExecutionEnv({ cwd: os.tmpdir(), shellProbeIo: fallbackIo });
  let output = '';
  const res = await okEnv.exec('printf ok', { onOutput: (t) => { output += t; } });
  assert.deepEqual(res, { ok: true, value: { exitCode: 0 } });
  assert.equal(output, 'ok');
});

test('LocalExecutionEnv: listDir/openDirReader skip entries whose lstat fails (EINVAL / EACCES) and still list the rest; open failures and aborts stay mapped', async (t) => {
  const dir = useTempDir(t, 'helmx-local-env-dirs-');
  await fs.mkdir(path.join(dir, 'alpha'));
  await fs.mkdir(path.join(dir, 'locked'));
  await fs.writeFile(path.join(dir, 'DumpStack.log.tmp'), '', 'utf8');
  const errno = (code: string, target: string): NodeJS.ErrnoException =>
    Object.assign(new Error(`${code}: lstat '${target}'`), { code, path: target });
  const dirScanIo: DirScanIo = {
    opendir: (target) => fs.opendir(target),
    readdir: (target) => fs.readdir(target, { withFileTypes: true }),
    lstat: async (target) => {
      const name = path.basename(target);
      if (name === 'DumpStack.log.tmp') throw errno('EINVAL', target);
      if (name === 'locked') throw errno('EACCES', target);
      return fs.lstat(target);
    },
  };
  const env = new LocalExecutionEnv({ cwd: dir, dirScanIo });

  const listed = await env.listDir(dir);
  assert.ok(listed.ok);
  assert.deepEqual(
    listed.value.map((e) => [e.name, e.kind, e.path]),
    [['alpha', 'directory', path.join(dir, 'alpha')]],
    'unreadable entries are skipped and readable ones are listed',
  );

  const opened = await env.openDirReader(dir);
  assert.ok(opened.ok);
  const names: string[] = [];
  let done = false;
  while (!done) {
    const page = await opened.value.next(1, BACKGROUND_CONTEXT);
    assert.ok(page.ok);
    names.push(...page.value.entries.map((e) => e.name));
    done = page.value.done;
  }
  await opened.value.close(BACKGROUND_CONTEXT);
  assert.deepEqual(names, ['alpha']);

  // Only the directory itself can fail the listing, with the SDK error codes preserved.
  const missing = await env.openDirReader(path.join(dir, 'missing'));
  assert.ok(!missing.ok);
  assert.equal(missing.error.code, 'not_found');
  assert.equal(missing.error.path, path.join(dir, 'missing'));
  const notDir = await env.listDir(path.join(dir, 'DumpStack.log.tmp'));
  assert.ok(!notDir.ok);
  assert.equal(notDir.error.code, 'not_directory');

  const aborted = new AbortController();
  aborted.abort();
  const abortedOpen = await env.openDirReader(dir, aborted.signal);
  assert.ok(!abortedOpen.ok);
  assert.equal(abortedOpen.error.code, 'aborted');
  const reopened = await env.openDirReader(dir);
  assert.ok(reopened.ok);
  const abortedPage = await reopened.value.next(1, withAbortSignal(aborted.signal, BACKGROUND_CONTEXT));
  assert.ok(!abortedPage.ok);
  assert.equal(abortedPage.error.code, 'aborted');
  await reopened.value.close(BACKGROUND_CONTEXT);
});

test('LocalExecutionEnv: writeFile preserves mode, follows symlinks, maps EISDIR/ELOOP/aborted; openBinaryReader enforces noFollow', async (t) => {
  const dir = useTempDir(t, 'helmx-local-env-write-');
  const env = new LocalExecutionEnv({ cwd: dir });

  const created = await env.writeFile('nested/out.txt', 'v1');
  assert.equal(created.ok, true);
  assert.equal(await fs.readFile(path.join(dir, 'nested', 'out.txt'), 'utf8'), 'v1');

  if (process.platform !== 'win32') {
    const script = path.join(dir, 'run.sh');
    await fs.writeFile(script, '#!/bin/sh\necho 1\n', 'utf8');
    await fs.chmod(script, 0o755);
    const updated = await env.writeFile('run.sh', '#!/bin/sh\necho 2\n');
    assert.equal(updated.ok, true);
    assert.equal((await fs.stat(script)).mode & 0o777, 0o755);

    const target = path.join(dir, 'dangling-target.txt');
    const link = path.join(dir, 'dangling-link.txt');
    await fs.symlink(target, link);
    const throughLink = await env.writeFile('dangling-link.txt', 'via-link');
    assert.equal(throughLink.ok, true);
    assert.equal((await fs.lstat(link)).isSymbolicLink(), true);
    assert.equal(await fs.readFile(target, 'utf8'), 'via-link');

    const refused = await env.openBinaryReader('dangling-link.txt', { noFollow: true });
    assert.equal(refused.ok, false);
    if (!refused.ok) assert.equal(refused.error.code, 'invalid');

    const loopA = path.join(dir, 'loop-a');
    const loopB = path.join(dir, 'loop-b');
    await fs.symlink(loopB, loopA);
    await fs.symlink(loopA, loopB);
    const loopWrite = await env.writeFile('loop-a', 'cycle');
    assert.equal(loopWrite.ok, false);
    if (!loopWrite.ok) assert.equal(loopWrite.error.code, 'invalid');
  }

  await fs.mkdir(path.join(dir, 'as-dir'));
  const dirWrite = await env.writeFile('as-dir', 'nope');
  assert.equal(dirWrite.ok, false);
  if (!dirWrite.ok) assert.equal(dirWrite.error.code, 'is_directory');

  const aborted = new AbortController();
  aborted.abort();
  const abortedWrite = await env.writeFile('aborted.txt', 'nope', aborted.signal);
  assert.equal(abortedWrite.ok, false);
  if (!abortedWrite.ok) {
    assert.equal(abortedWrite.error.code, 'aborted');
    assert.equal(abortedWrite.error.message, 'aborted');
  }
  assert.equal(existsSync(path.join(dir, 'aborted.txt')), false);
});

test('getShellEnv(win32): overriding baseEnv/extraEnv never creates duplicate Path and PATH keys', () => {
  const hasUpper = Object.hasOwn(process.env, 'PATH');
  const savedUpper = process.env['PATH'];
  const hasMixed = Object.hasOwn(process.env, 'Path');
  const savedMixed = process.env['Path'];
  try {
    delete process.env['PATH'];
    process.env['Path'] = 'C:\\Windows\\System32';
    const fromBase = getShellEnv(
      { PATH: 'C:\\helmx\\bin;C:\\Windows\\System32' },
      undefined,
      true,
      'win32',
    );
    assert.deepEqual(
      Object.keys(fromBase).filter((k) => k.toUpperCase() === 'PATH'),
      ['PATH'],
    );
    assert.equal(fromBase['PATH'], 'C:\\helmx\\bin;C:\\Windows\\System32');

    const merged = getShellEnv(
      { PATH: 'C:\\helmx\\bin;C:\\Windows\\System32' },
      { Path: 'C:\\custom;C:\\helmx\\bin;C:\\Windows\\System32' },
      true,
      'win32',
    );
    assert.deepEqual(
      Object.keys(merged).filter((k) => k.toUpperCase() === 'PATH'),
      ['Path'],
    );
    assert.equal(merged['Path'], 'C:\\custom;C:\\helmx\\bin;C:\\Windows\\System32');
  } finally {
    if (hasUpper && savedUpper !== undefined) process.env['PATH'] = savedUpper;
    else delete process.env['PATH'];
    if (hasMixed && savedMixed !== undefined) process.env['Path'] = savedMixed;
    else delete process.env['Path'];
  }
});

test('getShellEnv(unsetEnv): prunes the inherited baseline (exact + glob, case rules per platform) before baseEnv/extraEnv', () => {
  const upper = 'HELMX_TEST_GETSHELLENV_UNSET_UPPER';
  const lower = 'helmx_test_getshellenv_unset_upper';
  const glob = 'HELMX_TEST_GETSHELLENV_GLOB_A';
  const other = 'HELMX_TEST_GETSHELLENV_OTHER';
  const saved = new Map<string, string | undefined>([
    [upper, process.env[upper]],
    [glob, process.env[glob]],
    [other, process.env[other]],
  ]);
  const savedLower = process.platform === 'win32' ? undefined : process.env[lower];
  process.env[upper] = 'host-upper';
  process.env[glob] = 'host-glob';
  process.env[other] = 'host-other';
  // The win32 `process.env` proxy is case-insensitive: a lowercase twin cannot coexist with the uppercase
  // entry (assigning it would overwrite the uppercase value), so the twin is only materialised on POSIX hosts.
  if (process.platform !== 'win32') process.env[lower] = 'host-lower';
  try {
    const pick = (env: Record<string, string>, key: string): string | null => {
      const found = Object.keys(env).find((k) => (process.platform === 'win32' ? k.toUpperCase() === key.toUpperCase() : k === key));
      return found === undefined ? null : env[found]!;
    };

    // POSIX: exact-case only; the lowercase twin survives a `HELMX_TEST_GETSHELLENV_UNSET_UPPER` entry.
    const posix = getShellEnv(
      { HELMX_HUB_URL: 'http://hub' },
      { [upper]: 'explicit', EXTRA: '1' },
      true,
      'linux',
      { unsetEnv: [upper, 'HELMX_TEST_GETSHELLENV_GLOB_*'] },
    );
    assert.equal(pick(posix, upper), 'explicit', 'extraEnv is overlaid after unsetEnv and wins');
    // On a win32 host the lowercase lookup resolves to the uppercase key (case-insensitive proxy), which the
    // prune removed from the baseline and extraEnv then re-set.
    assert.equal(pick(posix, lower), process.platform === 'win32' ? 'explicit' : 'host-lower');
    assert.equal(pick(posix, glob), null);
    assert.equal(pick(posix, other), 'host-other');
    assert.equal(pick(posix, 'HELMX_HUB_URL'), 'http://hub');
    assert.equal(pick(posix, 'EXTRA'), '1');

    // win32: every case variant of an exact key is removed and globs match case-insensitively.
    const win = getShellEnv(undefined, undefined, true, 'win32', {
      unsetEnv: ['helmx_test_getshellenv_unset_upper', 'HELMX_TEST_GETSHELLENV_GLOB_*'],
    });
    assert.equal(pick(win, upper), null);
    assert.equal(pick(win, lower), null);
    assert.equal(pick(win, glob), null);
    assert.equal(pick(win, other), 'host-other');

    // Without unsetEnv the baseline is inherited unchanged (same object shape as before the option existed).
    const untouched = getShellEnv(undefined, undefined, true, 'linux');
    assert.equal(pick(untouched, upper), 'host-upper');
    assert.equal(pick(untouched, glob), 'host-glob');

    // Managed identity keys are still stripped and a baseEnv key named by unsetEnv is NOT removed
    // (the prune touches only the inherited host baseline).
    process.env['HELMX_EXECUTION_SCOPE'] = 'leak';
    try {
      const contract = getShellEnv({ [glob]: 'from-base' }, undefined, true, 'linux', {
        unsetEnv: ['HELMX_TEST_GETSHELLENV_GLOB_*', 'HELMX_EXECUTION_SCOPE'],
      });
      assert.equal(pick(contract, glob), 'from-base');
      assert.equal(pick(contract, 'HELMX_EXECUTION_SCOPE'), null);
    } finally {
      delete process.env['HELMX_EXECUTION_SCOPE'];
    }
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    // Only POSIX hosts ever carried the lowercase twin (see above), so only they restore it.
    if (process.platform !== 'win32') {
      if (savedLower === undefined) delete process.env[lower];
      else process.env[lower] = savedLower;
    }
  }
});
