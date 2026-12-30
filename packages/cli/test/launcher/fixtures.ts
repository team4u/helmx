/** Shared test fixtures for the Hub launcher (`packages/cli/test/launcher/*.test.ts`). */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { sanitizedHostEnv, useTempDir as makeDir, type CleanupRegistrar } from '@helmx/test-kit/node';
import {
  atomicWriteJson, controlEndpoint, createControlServer, HUB_CONTROL_PRODUCT, hubControlRecordPath, HUB_DATA_FORMATS,
  killProcessTree, resolveNpmCommand, writeCurrentRelease, readHubPidRecord, removeHubPidRecordIfMatch,
} from '@helmx/env-io';
import { defaultHubUpdateCore, type HubUpdateCore } from '@helmx/env-io/hub-payload';
import * as tar from 'tar';
import { UsageError, type LauncherIo } from '../../src/launcher/io.js';
import { stopHubGraceful, type GracefulStopResult, type StopHubOptions } from '../../src/launcher/process.js';

export const FAKE_PKG = '@fake/hub-payload';
export type FakePayloadMode = 'ok' | 'crash' | 'never-ready' | 'ignore-signal' | 'check-fail' | 'check-hang' | 'die-after-banner';

const START_MJS = `#!/usr/bin/env node
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import path from 'node:path';
const version = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
const mode = readFileSync(new URL('./payload-mode.txt', import.meta.url), 'utf8').trim();
const command = process.argv[2];
if (command === 'check-data') {
  const { dataFormats: formats } = JSON.parse(readFileSync(new URL('./manifest.json', import.meta.url), 'utf8'));
  console.log(JSON.stringify({ version, dataDir: process.env.HELMX_DATA_DIR, generation: null, formats }));
  process.exit(0);
}
if (command === 'check') {
  if (mode === 'check-fail') { console.error('[fake-payload] self-check failed (mode)'); process.exit(1); }
  if (mode === 'check-hang') { console.log('[fake-payload] self-check hanging'); setInterval(() => {}, 1 << 30); await new Promise(() => {}); }
  try { const dep = await import('fixture-inner-dep'); if (dep.marker !== 'inner-dep') throw new Error('bad marker'); }
  catch (e) { console.error('[fake-payload] inner file: dependency did not resolve:', e); process.exit(3); }
  console.log('[fake-payload] check ok'); process.exit(0);
}
if (command !== 'start') { console.error('usage: start.mjs <check|start>'); process.exit(1); }
if (mode === 'crash') { console.error('[fake-payload] crashing on start'); process.exit(3); }
if (mode === 'never-ready') { console.log('[fake-payload] never becoming ready'); setInterval(() => {}, 1 << 30); }
else {
  if (mode === 'ignore-signal') { process.on('SIGTERM', () => console.log('[fake-payload] ignoring SIGTERM')); process.on('SIGINT', () => {}); }
  const port = Number(process.env.HELMX_PORT ?? '3202'), host = process.env.HELMX_HOST ?? '127.0.0.1';
  const displayHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  const activityFile = process.env.HELMX_FIXTURE_ACTIVITY_FILE ?? (process.env.HELMX_DATA_DIR ? path.join(process.env.HELMX_DATA_DIR, 'hub-activity.json') : null);
  const stateFile = process.env.HELMX_FIXTURE_ACTIVITY_STATE ?? null;
  const startTimeSelf = (() => { try { const s = readFileSync('/proc/self/stat', 'utf8'); const raw = s.slice(s.lastIndexOf(')') + 2).trim().split(/\\s+/)[19]; return raw && /^\\d+$/.test(raw) ? Number(raw) : null; } catch { return null; } })();
  const defCounts = { activeConversations: 0, activeCompactions: 0, queuedConversations: 0, settlingConversations: 0 };
  const readState = () => { if (!stateFile) return { mode: 'idle', counts: defCounts }; try { const p = JSON.parse(readFileSync(stateFile, 'utf8')); return { mode: p.mode ?? 'idle', counts: { ...defCounts, ...(p.counts ?? {}) } }; } catch { return { mode: 'idle', counts: defCounts }; } };
  const writeActivity = () => {
    if (!activityFile) return;
    const state = readState();
    if (state.mode === 'missing') { try { unlinkSync(activityFile); } catch {} return; }
    try { mkdirSync(path.dirname(activityFile), { recursive: true }); } catch {}
    if (state.mode === 'garbage') { try { writeFileSync(activityFile, '{not-json', { flag: 'w' }); } catch {} return; }
    const rec = { schema: 1, launchId: process.env.HELMX_HUB_ACTIVITY_LAUNCH_ID ?? null, pid: process.pid, ppid: process.ppid, port, startTime: startTimeSelf, updatedAt: state.mode === 'stale' ? Date.now() - 3_600_000 : Date.now(), counts: state.counts };
    try { writeFileSync(activityFile + '.tmp', JSON.stringify(rec) + '\\n', { mode: 0o600 }); renameSync(activityFile + '.tmp', activityFile); } catch {}
  };
  console.log('[fake-payload] layout validated\\n[fake-payload] dependencies resolved');
  const server = createServer((req, res) => {
    if (req.url === '/api/auth/status') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ configured: true, authenticated: false })); return; }
    if (req.url === '/__version') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ version })); return; }
    res.writeHead(404); res.end();
  });
  server.listen(port, host, () => { writeActivity(); console.log(\`Helmx Hub: http://\${displayHost}:\${port}\`); });
  if (mode === 'die-after-banner') setTimeout(() => process.exit(9), 150);
  const rawMs = Number(process.env.FIXTURE_ACTIVITY_INTERVAL_MS);
  if (activityFile && mode !== 'ignore-signal') setInterval(writeActivity, Number.isFinite(rawMs) && rawMs > 0 ? Math.floor(rawMs) : 300).unref?.();
  if (mode !== 'ignore-signal') { const off = () => { if (activityFile) { try { unlinkSync(activityFile); } catch {} } process.exit(0); }; process.on('SIGTERM', off); process.on('SIGINT', off); }
}
`;

export interface FakePayloadOptions { dir: string; pkgName: string; version: string; mode?: FakePayloadMode; nodeEngines?: string; dependencies?: Record<string, string>; }

let cachedInnerDepTgz: Promise<Buffer> | undefined;
function getInnerDepTarballBytes(): Promise<Buffer> {
  cachedInnerDepTgz ??= (async () => {
    const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'helmx-fixture-inner-dep-'));
    try {
      const innerSrc = path.join(scratch, 'src');
      await fsp.mkdir(innerSrc, { recursive: true });
      await Promise.all([
        fsp.writeFile(path.join(innerSrc, 'package.json'), `${JSON.stringify({ name: 'fixture-inner-dep', version: '1.0.0', type: 'module', main: 'index.js' })}\n`),
        fsp.writeFile(path.join(innerSrc, 'index.js'), 'export const marker = "inner-dep";\n'),
      ]);
      const archivePath = path.join(scratch, 'fixture-inner-dep.tgz');
      await tar.create({ cwd: innerSrc, file: archivePath, gzip: true, portable: true, prefix: 'package' }, ['package.json', 'index.js']);
      return await fsp.readFile(archivePath);
    } finally { await fsp.rm(scratch, { recursive: true, force: true }).catch(() => undefined); }
  })();
  return cachedInnerDepTgz;
}

export async function writeFakePayload(options: FakePayloadOptions): Promise<string> {
  const { dir, pkgName, version } = options;
  const [innerDepBytes] = await Promise.all([getInnerDepTarballBytes(), fsp.mkdir(dir, { recursive: true })]);
  await Promise.all([
    fsp.writeFile(path.join(dir, 'fixture-inner-dep.tgz'), innerDepBytes),
    fsp.writeFile(path.join(dir, 'package.json'), `${JSON.stringify({ name: pkgName, version, private: true, dependencies: { 'fixture-inner-dep': 'file:./fixture-inner-dep.tgz', ...(options.dependencies ?? {}) } }, null, 2)}\n`),
    fsp.writeFile(path.join(dir, 'manifest.json'), `${JSON.stringify({ formatVersion: 1, name: pkgName, version, builtAt: new Date().toISOString(), nodeEngines: options.nodeEngines ?? '>=18.0.0', dataFormats: HUB_DATA_FORMATS, entries: { launcher: 'start.mjs', hubDataCheck: 'node_modules/@helmx/hub/dist/data-check.js' }, entryChecksums: { launcher: '0'.repeat(64) } }, null, 2)}\n`),
    fsp.writeFile(path.join(dir, 'payload-mode.txt'), options.mode ?? 'ok', 'utf8'),
    fsp.writeFile(path.join(dir, 'start.mjs'), START_MJS, 'utf8'),
  ]);
  return dir;
}

export async function commitFixtureRelease(root: string, version: string, opts: { pkgName?: string; mode?: FakePayloadMode; payloadSubdir?: string } = {}) {
  const pkgName = opts.pkgName ?? FAKE_PKG;
  const payloadDir = await writeFakePayload({ dir: path.join(root, opts.payloadSubdir ?? `payload-${version}`), pkgName, version, ...(opts.mode ? { mode: opts.mode } : {}) });
  const entryPath = path.join(root, 'releases', version, 'fixture', 'node_modules', ...pkgName.split('/'), 'start.mjs');
  await fsp.cp(payloadDir, path.dirname(entryPath), { recursive: true });
  await writeCurrentRelease(root, { version, updatedAt: new Date().toISOString(), entries: { entryPath } });
  return { payloadDir, entryPath };
}

async function packPayloadTarball(payloadDir: string): Promise<string> {
  const npm = resolveNpmCommand();
  const res = await new Promise<{ code: number | null; error?: Error; stdout: string; stderr: string }>((resolve) => {
    let stdout = '', stderr = '', settled = false;
    const child = spawn(npm.command, [...npm.args, 'pack', '--json', '--silent'], { cwd: payloadDir, shell: false });
    child.stdout?.on('data', (c: Buffer) => { stdout += c.toString('utf8'); });
    child.stderr?.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
    const done = (code: number | null, error?: Error) => { if (!settled) { settled = true; resolve({ code, error, stdout, stderr }); } };
    child.on('error', (e) => done(null, e)); child.on('close', (c) => done(c));
  });
  if (res.error || res.code !== 0) throw new Error(`npm pack failed (${payloadDir}): ${res.error?.message ?? `exit ${res.code}`}\n${res.stderr}`);
  const filename = (JSON.parse(res.stdout) as Array<{ filename: string }>)[0]?.filename;
  if (!filename) throw new Error(`npm pack returned no filename: ${res.stdout}`);
  return path.join(payloadDir, filename);
}

export function fixtureTarballPacker(): (payloadDir: string) => Promise<string> {
  const cache = new Map<string, Promise<string>>();
  return (payloadDir: string) => {
    let packed = cache.get(payloadDir);
    if (!packed) {
      const dest = path.join(path.dirname(payloadDir), `packed-${path.basename(payloadDir)}.tgz`);
      packed = new Promise<string>((resolve, reject) =>
        tar.c({ gzip: true, file: dest, prefix: 'package', C: payloadDir, portable: true }, readdirSync(payloadDir), (e) => e ? reject(new Error(`fixture tar pack failed: ${e.message}`)) : resolve(dest)),
      );
      cache.set(payloadDir, packed);
    }
    return packed;
  };
}

export const sriOf = async (file: string): Promise<string> => `sha512-${createHash('sha512').update(await fsp.readFile(file)).digest('base64')}`;

export const freePort = (): Promise<number> => new Promise((resolve, reject) => {
  const s = net.createServer(); s.unref(); s.on('error', reject);
  s.listen(0, '127.0.0.1', () => {
    const addr = s.address(), port = typeof addr === 'object' && addr ? addr.port : undefined;
    s.close(() => (port === undefined ? reject(new Error('failed to reserve a free port')) : resolve(port)));
  });
});

export function captureIo(env: NodeJS.ProcessEnv = {}) {
  let out = '', err = '';
  const io: LauncherIo = { env, out: (t) => { out += t; }, err: (t) => { err += t; } };
  return { io, outText: () => out, errText: () => err };
}

export async function pollUntil<T>(fn: () => Promise<T | undefined>, timeoutMs: number, message: string, intervalMs = 20): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error(`${message} (within ${timeoutMs}ms)`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

export const getJson = (port: number, pathname: string, timeoutMs = 10_000): Promise<unknown> =>
  pollUntil(async () => { try { const r = await fetch(`http://127.0.0.1:${port}${pathname}`); return r.ok ? await r.json() : undefined; } catch { return undefined; } }, timeoutMs, `GET :${port}${pathname} did not answer`);

export const waitUntilDead = (pid: number, timeoutMs = 10_000): Promise<void> =>
  pollUntil(async () => { try { process.kill(pid, 0); return undefined; } catch { return true; } }, timeoutMs, `pid ${pid} still alive`).then(() => undefined);

export function spawnAlienProcess(t: CleanupRegistrar): number {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { stdio: 'ignore', detached: true });
  child.unref();
  if (child.pid === undefined) throw new Error('failed to spawn alien process');
  t.onTestFinished(() => {
    if (child.exitCode === null && child.signalCode === null) cleanupPid(child.pid);
  });
  return child.pid;
}

export function cleanupPid(pid: number | undefined): void {
  if (pid !== undefined) { try { killProcessTree(pid); } catch { /* gone */ } }
}

export async function assertUsageError(promise: Promise<unknown>, code: string, msgMatch?: RegExp): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof UsageError, `expected UsageError(${code}), got ${String(error)}`);
    assert.equal(error.code, code);
    if (msgMatch) assert.match(error.message, msgMatch);
    return true;
  });
}

export async function startFakeControlServer(
  t: CleanupRegistrar,
  dataDir: string,
  opts: { instanceId: string; pid: number; port?: number; version?: string; startedAt?: string; state?: string; onStop?: () => Promise<void> },
) {
  const version = opts.version ?? '1.0.0';
  const endpoint = controlEndpoint(dataDir, opts.instanceId, HUB_CONTROL_PRODUCT);
  const server = createControlServer({ endpoint, instanceId: opts.instanceId, onStatus: () => ({ pid: opts.pid, state: opts.state ?? 'serving', version }), onStop: opts.onStop ?? (async () => {}) });
  await server.listening;
  t.onTestFinished(() => server.close());
  await atomicWriteJson(hubControlRecordPath(dataDir), { instanceId: opts.instanceId, endpoint, pid: opts.pid, version, port: opts.port ?? 4_444, startedAt: opts.startedAt ?? new Date().toISOString() }, { mode: 0o600 });
  return { endpoint, close: () => server.close() };
}

export function releaseFixture(t: CleanupRegistrar, root: string, latest: string, extraEnv?: Record<string, string>) {
  const dataDir = makeDir(t, 'helmx-launcher-data-');
  const captured = captureIo(sanitizedHostEnv({ HELMX_PAYLOAD_PACKAGE: FAKE_PKG, HELMX_DATA_DIR: dataDir, ...extraEnv }));
  const payloads = new Map<string, string>();
  const addPayload = async (version: string, mode?: FakePayloadMode, nodeEngines?: string) => {
    const dir = await writeFakePayload({ dir: path.join(root, `payload-${version}`), pkgName: FAKE_PKG, version, mode, nodeEngines });
    payloads.set(version, dir);
    return dir;
  };
  const core = createFakeCore(latest, payloads);
  const source = { root, io: captured.io, core, pkgName: FAKE_PKG, registryUrl: 'https://registry.example.com' };
  return { root, ...captured, dataDir, addPayload, core, source };
}

export function createFakeCore(latest: string, payloads = new Map<string, string>()) {
  const pack = fixtureTarballPacker(), real = defaultHubUpdateCore();
  const core: HubUpdateCore & { npmCalls: string[][] } = {
    npmCalls: [],
    fetchLatestVersion: async () => latest,
    async downloadVerifiedTarball(_registryUrl, _pkgName, version, destPath) {
      const source = payloads.get(version);
      if (!source) throw new Error(`fake registry: no payload fixture for ${version}`);
      await fsp.mkdir(path.dirname(destPath), { recursive: true });
      await fsp.copyFile(await pack(source), destPath);
    },
    async runNpm(args, cwd) {
      core.npmCalls.push([...args]);
      if (args[0] !== 'install') throw new Error(`fake npm: unsupported command ${args[0]}`);
      if (args[1] !== undefined && !args[1]!.startsWith('--')) throw new Error(`fake npm: unexpected positional argument ${args[1]}`);
      const target = path.join(cwd, 'node_modules');
      await fsp.mkdir(target, { recursive: true });
      for (const entry of await fsp.readdir(cwd)) {
        if (!entry.endsWith('.tgz')) continue;
        const depDir = path.join(target, entry.slice(0, -4));
        await fsp.mkdir(depDir, { recursive: true });
        await tar.extract({ f: path.join(cwd, entry), cwd: depDir, strip: 1 });
      }
    },
    stageRelease: (root, version, extractor, stageOptions) => real.stageRelease(root, version, extractor, stageOptions),
  };
  return core;
}

export async function createFakeRegistry(pkgName: string, latest: string) {
  const registryUrl = 'https://registry.fake.local';
  const tarballs = new Map<string, { file: string; integrity?: string }>();
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    const tb = /\/tarball\/([^/]+)$/.exec(url);
    if (tb) {
      const s = tarballs.get(decodeURIComponent(tb[1]!));
      return s ? new Response(new Uint8Array(await fsp.readFile(s.file)), { status: 200 }) : new Response('no such tarball', { status: 404 });
    }
    if (url.endsWith('/latest')) return Response.json({ name: pkgName, version: latest });
    const exact = /\/([^/]+)\/([0-9][^/]*)$/.exec(url.replace(registryUrl, ''));
    if (exact) {
      const version = exact[2]!, s = tarballs.get(version);
      return s ? Response.json({ name: pkgName, version, dist: { integrity: s.integrity ?? (await sriOf(s.file)), tarball: `${registryUrl}/tarball/${encodeURIComponent(version)}` } }) : new Response('version not found', { status: 404 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  return { registryUrl, serve: async (v: string, file: string, o?: { integrity?: string }) => { tarballs.set(v, { file, ...(o?.integrity !== undefined ? { integrity: o.integrity } : {}) }); }, fetchImpl };
}

export async function prepareNestedDepPayload(root: string, version: string, pkgName: string): Promise<string> {
  const depDir = path.join(root, 'dep-pkg');
  await fsp.mkdir(depDir, { recursive: true });
  await Promise.all([
    fsp.writeFile(path.join(depDir, 'package.json'), `${JSON.stringify({ name: '@fake/dep', version: '1.0.0', main: 'index.js' })}\n`),
    fsp.writeFile(path.join(depDir, 'index.js'), `export const marker = 'dep-of-${version}';\n`, 'utf8'),
  ]);
  const depTarball = await fixtureTarballPacker()(depDir), depTgzName = path.basename(depTarball);
  const payloadDir = path.join(root, `nested-payload-${version}`);
  await writeFakePayload({ dir: payloadDir, pkgName, version, dependencies: { '@fake/dep': `file:./${depTgzName}` } });
  await fsp.copyFile(depTarball, path.join(payloadDir, depTgzName));
  return await packPayloadTarball(payloadDir);
}

export const stopFixtureHub = (root: string, io: LauncherIo, options?: StopHubOptions): Promise<GracefulStopResult> =>
  stopHubGraceful(root, { ...io, env: { ...io.env, HELMX_DATA_DIR: path.join(root, 'control-probe-data-dir') } }, options);

export async function stopStartedFixtureHub(root: string, io: LauncherIo, pid: number): Promise<void> {
  if (process.platform === 'linux') {
    const stopped = await stopFixtureHub(root, io);
    assert.deepEqual([stopped.wasRunning, stopped.via, stopped.escalated, stopped.pid], [true, 'pid-proof', false, pid]);
    await waitUntilDead(pid);
    assert.equal(await readHubPidRecord(root), null);
    return;
  }
  await assertUsageError(stopFixtureHub(root, io), 'hub_identity_unverifiable');
  process.kill(pid, 0);
  const record = await readHubPidRecord(root);
  assert.ok(record !== null && record.pid === pid);
  cleanupPid(pid);
  await waitUntilDead(pid);
  await removeHubPidRecordIfMatch(root, record);
  assert.equal(await readHubPidRecord(root), null);
}
