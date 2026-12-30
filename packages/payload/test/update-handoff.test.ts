/**
 * End-to-end tests for `packages/payload/src/update-handoff.mjs` over the shared `@helmx/env-io`
 * Hub-switch engine: happy path, listen-URL drift after commit, non-fatal clearBlockedRelease warning,
 * and writeHubPidRecord failure cleanup.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { test, type TestContext } from 'vitest';
import { fileURLToPath } from 'node:url';
import {
  atomicWriteJson, controlEndpoint, createControlServer, HUB_CONTROL_PRODUCT, hubControlRecordPath, HUB_DATA_FORMATS,
  isProcessAlive, killProcessTree, readBlockedRelease, readCurrentRelease, readHubPidRecord,
  writeBlockedRelease, writeCurrentRelease, writeLaunchConfig,
} from '@helmx/env-io';
import { readUpdateReady, writeUpdateReady } from '@helmx/env-io/hub-payload';
import { freePort, makeTestTempDir } from './helpers/artifact-harness.js';

const HANDOFF_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/update-handoff.mjs');

/**
 * Kill a hub process at test end by pid. Only for processes expected to still be running then
 * (a `hub.pid` written by a successful handoff): Windows recycles a dead process's pid at once, so
 * a pid whose process already exited may already belong to an unrelated process and killing it
 * would take that innocent process down.
 */
function trackRunningHubPid(t: TestContext, pid: number | undefined): void {
  t.onTestFinished(() => {
    if (pid !== undefined && pid > 0) try { killProcessTree(pid); } catch { /* already exited */ }
  });
}

async function takePidRecord(t: TestContext, root: string) {
  const pidRecord = await readHubPidRecord(root);
  assert.ok(pidRecord !== null, 'hub.pid must be written');
  trackRunningHubPid(t, pidRecord.pid);
  return pidRecord;
}

async function writeFakeReleaseEntry(
  root: string, version: string,
  options: { bannerUrl?: (port: string) => string; spawnedPidFile?: string } = {},
): Promise<{ releaseDir: string; entryPath: string }> {
  const releaseDir = path.join(root, 'releases', version, 'candidate');
  await fsp.mkdir(releaseDir, { recursive: true });
  const entryPath = path.join(releaseDir, 'start.mjs');
  const recordPid = options.spawnedPidFile ? `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(options.spawnedPidFile)}, String(process.pid), 'utf8');` : '';
  const urlExpr = options.bannerUrl ? `(${JSON.stringify(options.bannerUrl('__PORT__'))}).replace('__PORT__', port)` : '`http://127.0.0.1:${port}`';
  await atomicWriteJson(path.join(releaseDir, 'manifest.json'), { formatVersion: 1, version, dataFormats: HUB_DATA_FORMATS, entries: { hubDataCheck: 'node_modules/@helmx/hub/dist/data-check.js' } });
  const script = `#!/usr/bin/env node
if (process.argv[2] === 'check-data') {
  console.log(JSON.stringify({ version: '${version}', dataDir: process.env.HELMX_DATA_DIR, generation: null, formats: ${JSON.stringify(HUB_DATA_FORMATS)} }));
  process.exit(0);
}
${recordPid}\nconst port = process.env.HELMX_PORT || '3202';\nprocess.stdout.write(\`Helmx Hub: \${${urlExpr}}\\n\`);\nconst t = setInterval(() => {}, 60_000);\nfor (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => { clearInterval(t); process.exit(0); });\n`;
  await fsp.writeFile(entryPath, script, { encoding: 'utf8', mode: 0o755 });
  return { releaseDir, entryPath };
}

async function setupAndRunHandoff(
  t: TestContext,
  opts: {
    prefix: string; launchId: string;
    v2Options?: (root: string) => { bannerUrl?: (port: string) => string; spawnedPidFile?: string };
    beforeRun?: (root: string) => Promise<void>;
  },
) {
  const root = makeTestTempDir(t, `helmx-handoff-${opts.prefix}-`);
  const dataDir = makeTestTempDir(t, `helmx-handoff-${opts.prefix}-data-`);
  const port = await freePort();
  const [v1, v2] = [await writeFakeReleaseEntry(root, '1.0.0'), await writeFakeReleaseEntry(root, '1.1.0', opts.v2Options?.(root))];
  const previousRecord = { version: '1.0.0', updatedAt: '2026-01-01T00:00:00.000Z', entries: { entryPath: v1.entryPath } };
  await writeCurrentRelease(root, previousRecord);
  await writeLaunchConfig(root, { port, host: '127.0.0.1', dataDir });
  await writeUpdateReady(root, { version: '1.1.0', entryPath: 'start.mjs', releaseDir: v2.releaseDir, tag: 'latest', stagedAt: new Date().toISOString() });
  await opts.beforeRun?.(root);

  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60_000);'], { stdio: 'ignore' });
  assert.ok(child.pid !== undefined);
  // Handle-based kill: exact even once the child has exited (its pid may already be recycled).
  const killStandaloneChild = () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM'); };
  t.onTestFinished(killStandaloneChild);
  const instanceId = 'a'.repeat(32);
  const endpoint = controlEndpoint(dataDir, instanceId, HUB_CONTROL_PRODUCT);
  const server = createControlServer({
    endpoint, instanceId,
    onStatus: () => ({ pid: child.pid!, state: 'serving', version: '1.0.0' }),
    onStop: async () => { killStandaloneChild(); },
  });
  await server.listening;
  t.onTestFinished(() => server.close());
  await atomicWriteJson(hubControlRecordPath(dataDir), { instanceId, endpoint, pid: child.pid, version: '1.0.0', port, startedAt: new Date().toISOString() }, { mode: 0o600 });

  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('HELMX_'))),
    HELMX_PORT: String(port), HELMX_HOST: '127.0.0.1', HELMX_HANDOFF_ROOT: root, HELMX_HANDOFF_TARGET: '1.1.0',
    HELMX_HANDOFF_ENTRY: v2.entryPath, HELMX_HANDOFF_RELEASE_DIR: v2.releaseDir, HELMX_HANDOFF_DATA_DIR: dataDir,
    HELMX_HANDOFF_CONTROL_ENDPOINT: endpoint, HELMX_HANDOFF_CONTROL_INSTANCE_ID: instanceId,
    HELMX_HANDOFF_LAUNCH_ID: opts.launchId, HELMX_HANDOFF_GRACE_MS: '0', HELMX_HANDOFF_TEST_READY_TIMEOUT_MS: '10000',
  };
  const result = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
    const proc = spawn(process.execPath, [HANDOFF_SCRIPT], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    proc.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    proc.on('error', reject).on('exit', (code) => resolve({ code, stderr }));
  });
  return { root, dataDir, port, v1, v2, previousRecord, result };
}

test.concurrent('update-handoff: switches cleanly over control channel, verifies listen URL, writes hub.pid atomically, and clears ready/blocked', async (t) => {
  const { root, dataDir, port, v2, result } = await setupAndRunHandoff(t, {
    prefix: 'ok', launchId: 'handoff-launch-ok',
    beforeRun: (r) => writeBlockedRelease(r, { version: '0.9.0', reason: 'stale block', at: new Date().toISOString() }),
  });
  assert.equal(result.code, 0, `handoff should succeed; stderr:\n${result.stderr}`);

  const pidRecord = await takePidRecord(t, root);
  assert.deepEqual(
    { version: pidRecord.version, entryPath: pidRecord.entryPath, port: pidRecord.port, host: pidRecord.host, dataDir: pidRecord.dataDir, launchId: pidRecord.launchId },
    { version: '1.1.0', entryPath: v2.entryPath, port, host: '127.0.0.1', dataDir, launchId: 'handoff-launch-ok' },
  );
  if (process.platform === 'linux') assert.ok(typeof pidRecord.startTime === 'number' && pidRecord.startTime >= 0);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(root, 'hub.pid')).mode & 0o777, 0o600);
  assert.deepEqual((await fsp.readdir(root)).filter((f) => f.endsWith('.tmp')), []);
  const current = await readCurrentRelease(root);
  assert.deepEqual({ version: current?.version, entryPath: current?.entries['entryPath'] }, { version: '1.1.0', entryPath: v2.entryPath });
  assert.equal(await readUpdateReady(root), null);
  assert.equal(await readBlockedRelease(root), null);
});

test.concurrent('update-handoff: rejects mismatched listen URL after commit, keeps current.json and blocks target', async (t) => {
  const { root, result } = await setupAndRunHandoff(t, {
    prefix: 'mismatch', launchId: 'handoff-launch-mismatch',
    v2Options: () => ({ bannerUrl: (p) => `http://10.0.0.9:${p}` }),
  });
  assert.equal(result.code, 1, 'mismatched listen URL must fail handoff');
  assert.match(result.stderr, /launch configuration expects http:\/\/127\.0\.0\.1:/);
  assert.match(result.stderr, /Automatic rollback disabled/);
  assert.equal((await readCurrentRelease(root))?.version, '1.1.0');
  assert.equal(await readHubPidRecord(root), null);
  const blocked = await readBlockedRelease(root);
  assert.equal(blocked?.version, '1.1.0');
  assert.match(blocked?.reason ?? '', /launch configuration expects/);
});

test.concurrent('update-handoff: clearBlockedRelease failure after startup does not roll back', async (t) => {
  const warn = await setupAndRunHandoff(t, {
    prefix: 'clearwarn', launchId: 'handoff-clearwarn',
    beforeRun: async (r) => { await fsp.mkdir(path.join(r, 'update-blocked.json', 'nested'), { recursive: true }); },
  });
  assert.equal(warn.result.code, 0, warn.result.stderr);
  assert.equal((await takePidRecord(t, warn.root)).version, '1.1.0');
  assert.equal((await readCurrentRelease(warn.root))?.version, '1.1.0');
  assert.equal(await readUpdateReady(warn.root), null);
  assert.match(warn.result.stderr, /warning: hub 1\.1\.0 started, but failed to clear update-blocked\.json/);
});

test.concurrent('update-handoff: writeHubPidRecord failure kills spawned child and preserves committed target', async (t) => {
  let spawnedTargetPidFile = '';
  const fail = await setupAndRunHandoff(t, {
    prefix: 'pidfail', launchId: 'handoff-pidfail',
    v2Options: (r) => ({ spawnedPidFile: (spawnedTargetPidFile = path.join(r, 'spawned-target.pid')) }),
    beforeRun: async (r) => { await fsp.mkdir(path.join(r, 'hub.pid', 'nested'), { recursive: true }); },
  });
  assert.equal(fail.result.code, 1);
  assert.equal((await readCurrentRelease(fail.root))?.version, '1.1.0');
  const targetPid = Number((await fsp.readFile(spawnedTargetPidFile, 'utf8')).trim());
  assert.ok(Number.isInteger(targetPid) && targetPid > 0);
  assert.match(fail.result.stderr, new RegExp(`killed spawned hub pid ${targetPid} \\(exit confirmed\\)`));
  // On Windows another process may already own the recycled pid, so a bare pid proves nothing there
  // (and must never be killed by pid here); elsewhere pids are not recycled within a test run.
  if (process.platform !== 'win32') assert.equal(isProcessAlive(targetPid), false);
});
