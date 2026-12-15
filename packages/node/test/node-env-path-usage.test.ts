import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { cleanupDir, makeTempDir } from '@helmx/test-kit/node';
import { createNodeEnvRpcServer, type NodeEnvRpcServer } from '../src/index.js';
import { LocalExecutionEnv } from '../src/daemon/local-env.js';
import { assertRpcErr, openEnvRpcServer, saveEnv } from './helpers/node-cli-helpers.js';

let rootDir: string;
let server: NodeEnvRpcServer;

beforeAll(async () => {
  rootDir = await makeTempDir('helmx-node-pathusage-');
  server = createNodeEnvRpcServer({ defaultCwd: rootDir });
});

afterAll(async () => {
  await server.dispose().catch(() => undefined);
  await cleanupDir(rootDir);
});

function holdProcess(target: string): { pid: number; stop: () => Promise<void> } {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { cwd: target, stdio: 'ignore' });
  assert.ok(child.pid !== undefined);
  return {
    pid: child.pid,
    stop: () => new Promise<void>((resolve) => { child.once('exit', () => resolve()); child.kill('SIGKILL'); }),
  };
}

describe('envPathUsage', () => {
  it('real /proc: matches child cwd and open fd, clears after exit (not_supported off Linux)', async () => {
    const wtA = join(rootDir, 'wt-a'), wtB = join(rootDir, 'wt-b');
    mkdirSync(wtA, { recursive: true });
    mkdirSync(wtB, { recursive: true });
    if (process.platform !== 'linux') {
      assertRpcErr(await server.envPathUsage!({ path: wtA }), 'not_supported');
      assertRpcErr(await server.envPathUsage!({ path: wtB }), 'not_supported');
      return;
    }

    const holder = holdProcess(wtA);
    try {
      const r = await server.envPathUsage!({ path: wtA });
      assert.equal(r.ok, true, r.ok ? '' : r.error.message);
      if (r.ok) {
        const hit = r.value.processes.find((p) => p.pid === holder.pid);
        assert.ok(hit && hit.source === 'cwd' && hit.path === wtA && typeof hit.name === 'string');
        assert.ok(typeof r.value.complete === 'boolean' && typeof r.value.unobservable === 'number' && r.value.unobservable >= 0);
        if (!r.value.complete) assert.ok(r.value.diagnostics.length > 0);
      }
    } finally {
      await holder.stop();
    }
    const after = await server.envPathUsage!({ path: wtA });
    assert.ok(after.ok && !after.value.processes.some((p) => p.pid === holder.pid));

    const held = join(wtB, 'held.log');
    writeFileSync(held, 'x');
    const fd = openSync(held, 'r');
    try {
      const r = await server.envPathUsage!({ path: wtB });
      assert.ok(r.ok);
      const hit = r.value.processes.find((p) => p.pid === process.pid && p.source === 'fd');
      assert.ok(hit && hit.path === held);
    } finally {
      closeSync(fd);
    }
  });

  it('fixture procRoot deduplicates cwd/fd, enforces segment boundaries, validates platform & input', async (t) => {
    const target = join(rootDir, 'real-wt');
    mkdirSync(target, { recursive: true });
    if (process.platform !== 'linux') {
      const gated = createNodeEnvRpcServer({ defaultCwd: rootDir });
      t.onTestFinished(() => gated.dispose().catch(() => undefined));
      assertRpcErr(await gated.envPathUsage!({ path: target }), 'not_supported', new RegExp(process.platform));
    } else {
      const fakeProc = join(rootDir, 'fake-proc');
      mkdirSync(join(fakeProc, '42', 'fd'), { recursive: true });
      mkdirSync(join(target, 'sub'));
      mkdirSync(join(rootDir, 'real-wtb'), { recursive: true });
      writeFileSync(join(target, 'file.txt'), 'x');
      symlinkSync(join(target, 'sub'), join(fakeProc, '42', 'cwd'));
      symlinkSync(join(target, 'file.txt'), join(fakeProc, '42', 'fd', '3'));
      const fixtureServer = createNodeEnvRpcServer({ defaultCwd: rootDir, pathUsage: { procRoot: fakeProc } });
      t.onTestFinished(() => fixtureServer.dispose().catch(() => undefined));

      const r = await fixtureServer.envPathUsage!({ path: target });
      assert.ok(r.ok);
      assert.deepEqual([r.value.matchedTotal, r.value.processes.length, r.value.processes[0]?.pid, r.value.processes[0]?.source, r.value.complete], [1, 1, 42, 'cwd', true]);
      const neighbor = await fixtureServer.envPathUsage!({ path: join(rootDir, 'real-wtb') });
      assert.ok(neighbor.ok && neighbor.value.matchedTotal === 0);
    }

    for (const platform of ['darwin', 'win32']) {
      const s = createNodeEnvRpcServer({ defaultCwd: rootDir, pathUsage: { platform: () => platform } });
      t.onTestFinished(() => s.dispose().catch(() => undefined));
      assertRpcErr(await s.envPathUsage!({ path: '/wt' }), 'not_supported', new RegExp(platform));
    }

    for (const input of [null, 'x', { path: '/wt', extra: 1 }, { path: 'relative/x' }, { path: '/a\u0000b' }, { path: '' }]) {
      assertRpcErr(await server.envPathUsage!(input as never), 'invalid');
    }
  });
});

describe('managed env var stripping (HELMX_TOKEN / HELMX_EXECUTION_SCOPE)', () => {
  const probeCmd = [process.execPath, '-e', "console.log(JSON.stringify({t: process.env.HELMX_TOKEN ?? '', s: process.env.HELMX_EXECUTION_SCOPE ?? ''}))"];

  it('strips daemon host managed vars in envExec and LocalExecutionEnv.exec while honoring explicit caller injections', async (t) => {
    saveEnv(t, { HELMX_TOKEN: 'daemon-own-secret', HELMX_EXECUTION_SCOPE: 'stale-daemon-scope' });
    const c1: string[] = [];
    const { server: s1 } = openEnvRpcServer(t, { onExecOutput: (e) => c1.push(e.text) });
    assert.equal((await s1.envExec({ execId: 'strip-1', command: probeCmd })).ok, true);
    assert.deepEqual(JSON.parse(c1.join('').trim()), { t: '', s: '' });

    const c2: string[] = [];
    const { server: s2 } = openEnvRpcServer(t, { onExecOutput: (e) => c2.push(e.text) });
    assert.equal((await s2.envExec({ execId: 'strip-2', command: probeCmd, env: { HELMX_EXECUTION_SCOPE: 'worktree:node-x:/wt' } })).ok, true);
    assert.equal((JSON.parse(c2.join('').trim()) as { s?: string }).s, 'worktree:node-x:/wt');

    let out = '';
    const r = await new LocalExecutionEnv({ cwd: rootDir }).exec(probeCmd, { onOutput: (txt) => { out += txt; } });
    assert.equal(r.ok, true, r.ok ? '' : r.error.message);
    assert.deepEqual(JSON.parse(out.trim()), { t: '', s: '' });
  });
});
