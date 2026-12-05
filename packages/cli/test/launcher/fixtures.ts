/**
 * Test fixtures for the Hub launcher:
 *
 * - fake npm payloads: a self-contained `start.mjs` mirroring the real payload contract
 *   (`check` self-verification, `start` verifying then serving `/api/auth/status`) with injectable
 *   failure modes. On a successful listen it prints the real Hub startup banner —
 *   `Helmx Hub: http://<host>:<port>` — which the launcher's readiness gate scans for;
 * - a port-shaped fake `UpdateCore`: the registry (`fetchLatestVersion`) and npm (`runNpm`)
 *   seams are stubbed (no network, no npm), while immutable staging delegates to the REAL
 *   `@helmx/env-io` update engine so launcher tests cannot drift from the generic semantics. The fake
 *   registry download serves a REAL `package/`-rooted tarball of the fixture payload (packed
 *   in-process with the `tar` library), because the production staging unpacks it for real;
 * - a fake registry `fetch` serving real `npm pack` tarballs with correct sha512 SRI metadata,
 *   for golden-path staging through the full production extractor (real download verification +
 *   real unpack + real npm install + real self-check);
 * - every fixture payload carries one inner `file:./fixture-inner-dep.tgz` dependency (the real
 *   payload ships `@helmx/*` exactly this way): `start.mjs check` imports it, so every staging
 *   path — fake or golden — proves the unpack-then-install ordering actually completed the
 *   dependency closure (a direct `npm install <outer.tgz>` fails with ENOENT on real artifacts);
 * - the fixture payload exposes no control channel, so stopping it is only provable through the
 *   Linux `/proc` start-time identity (`stopStartedFixtureHub` asserts both the Linux stop and the
 *   fail-closed refusal elsewhere).
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { killProcessTree, resolveNpmCommand } from '@helmx/env-io';
import { defaultHubUpdateCore, type HubUpdateCore } from '@helmx/env-io/hub-payload';
import * as tar from 'tar';
import { UsageError, type LauncherIo } from '../../src/launcher/io.js';
import { readPidRecord, removePidFileIfMatch } from '../../src/launcher/records.js';
import { stopHubGraceful, type GracefulStopResult, type StopHubOptions } from '../../src/launcher/process.js';

export type FakePayloadMode =
  | 'ok' // normal startup: log lines, listen, banner
  | 'crash' // start exits immediately with code 3
  | 'never-ready' // start stays alive but never prints the banner
  | 'ignore-signal' // healthy server that ignores SIGTERM (escalation path)
  | 'wrong-port-banner' // prints a banner naming a different port (port-filter path)
  | 'check-fail' // `start.mjs check` exits 1
  | 'check-hang' // `start.mjs check` never exits (staging timeout path)
  | 'die-after-banner'; // prints the banner, then exits: readiness-tail death window

const START_MJS = `#!/usr/bin/env node
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
const version = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
const mode = readFileSync(new URL('./payload-mode.txt', import.meta.url), 'utf8').trim();
const command = process.argv[2];
if (command === 'check') {
  if (mode === 'check-fail') { console.error('[fake-payload] self-check failed (mode)'); process.exit(1); }
  if (mode === 'check-hang') {
    console.log('[fake-payload] self-check hanging');
    setInterval(() => {}, 1 << 30);
    await new Promise(() => {}); // park forever (top-level await; never falls through)
  }
  // The inner file: dependency must resolve — proves the candidate's npm install completed
  // inside the unpacked payload root (the real payload ships @helmx/* the same way).
  try {
    const dep = await import('fixture-inner-dep');
    if (dep.marker !== 'inner-dep') throw new Error('bad marker');
  } catch (error) {
    console.error('[fake-payload] inner file: dependency did not resolve:', error);
    process.exit(3);
  }
  console.log('[fake-payload] check ok');
  process.exit(0);
}
if (command !== 'start') { console.error('usage: start.mjs <check|start>'); process.exit(1); }
if (mode === 'crash') { console.error('[fake-payload] crashing on start'); process.exit(3); }
if (mode === 'never-ready') { console.log('[fake-payload] never becoming ready'); setInterval(() => {}, 1 << 30); }
else {
  if (mode === 'ignore-signal') { process.on('SIGTERM', () => console.log('[fake-payload] ignoring SIGTERM')); process.on('SIGINT', () => {}); }
  const port = Number(process.env.HELMX_PORT ?? '3202');
  const host = process.env.HELMX_HOST ?? '127.0.0.1';
  const displayHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  const bannerPort = mode === 'wrong-port-banner' ? (port === 1 ? 2 : 1) : port;

  // ---- activity heartbeat writer (mirrors the real hub's @helmx/hub activity-heartbeat) ----
  // Enabled only when a data directory is resolvable (HELMX_DATA_DIR): the launcher's update
  // busy-gate binds this record to hub.pid's wrapper identity. The state file (optional) is
  // re-read every tick so tests can flip busy/idle/stale/missing/garbage at runtime.
  const activityFile = process.env.HELMX_FIXTURE_ACTIVITY_FILE ??
    (process.env.HELMX_DATA_DIR ? path.join(process.env.HELMX_DATA_DIR, 'hub-activity.json') : null);
  const stateFile = process.env.HELMX_FIXTURE_ACTIVITY_STATE ?? null;
  const startTimeSelf = (() => {
    try {
      const stat = readFileSync('/proc/self/stat', 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\\s+/);
      const raw = fields[19];
      return raw !== undefined && /^\\d+$/.test(raw) ? Number(raw) : null;
    } catch { return null; }
  })();
  const defaultCounts = { activeConversations: 0, activeCompactions: 0, queuedConversations: 0, settlingConversations: 0 };
  const readActivityState = () => {
    if (stateFile === null) return { mode: 'idle', counts: defaultCounts };
    try {
      const parsed = JSON.parse(readFileSync(stateFile, 'utf8'));
      return { mode: parsed.mode ?? 'idle', counts: { ...defaultCounts, ...(parsed.counts ?? {}) } };
    } catch { return { mode: 'idle', counts: defaultCounts }; }
  };
  const writeActivity = () => {
    if (activityFile === null) return;
    const state = readActivityState();
    if (state.mode === 'missing') { try { unlinkSync(activityFile); } catch {} return; }
    try { mkdirSync(path.dirname(activityFile), { recursive: true }); } catch {}
    if (state.mode === 'garbage') { try { writeFileSync(activityFile, '{not-json', { flag: 'w' }); } catch {} return; }
    const updatedAt = state.mode === 'stale' ? Date.now() - 3_600_000 : Date.now();
    const record = { schema: 1, launchId: process.env.HELMX_HUB_ACTIVITY_LAUNCH_ID ?? null, pid: process.pid, ppid: process.ppid, port, startTime: startTimeSelf, updatedAt, counts: state.counts };
    const tmp = activityFile + '.tmp';
    try { writeFileSync(tmp, JSON.stringify(record) + '\\n', { mode: 0o600 }); renameSync(tmp, activityFile); } catch {}
  };

  // Preceding log lines on purpose: the readiness scan must find the banner mid-chunk (#72).
  console.log('[fake-payload] layout validated');
  console.log('[fake-payload] dependencies resolved');
  const server = createServer((req, res) => {
    if (req.url === '/api/auth/status') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ configured: true, authenticated: false }));
      return;
    }
    if (req.url === '/__version') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ version }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(port, host, () => {
    writeActivity(); // write before the banner: readiness implies a bound heartbeat record
    console.log(\`Helmx Hub: http://\${displayHost}:\${bannerPort}\`);
  });
  if (mode === 'die-after-banner') {
    // Readiness-tail death: the banner is already scannable when the process dies, so a slow
    // post-readiness gate (health probe) walks the launcher into recording an already-dead hub.
    setTimeout(() => process.exit(9), 150);
  }
  const activityIntervalMs = (() => {
    const raw = Number(process.env.FIXTURE_ACTIVITY_INTERVAL_MS);
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 300;
  })();
  if (activityFile !== null && mode !== 'ignore-signal') setInterval(writeActivity, activityIntervalMs).unref?.();
  if (mode !== 'ignore-signal') {
    const shutdown = () => { if (activityFile !== null) { try { unlinkSync(activityFile); } catch {} } process.exit(0); };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
  }
}
`;

export interface FakePayloadOptions {
  dir: string;
  pkgName: string;
  version: string;
  mode?: FakePayloadMode;
  /** Written into manifest.json; the staging nodeEngines gate compares it against the launcher's Node. */
  nodeEngines?: string;
  /** Merged into package.json (e.g. bundled `file:./dep.tgz` dependencies for goldens). */
  dependencies?: Record<string, string>;
}

/** Cached constant `fixture-inner-dep.tgz` bytes so every fake payload skips redundant tar+gzip packing. */
let cachedInnerDepTgz: Promise<Buffer> | undefined;

function getInnerDepTarballBytes(): Promise<Buffer> {
  if (cachedInnerDepTgz === undefined) {
    cachedInnerDepTgz = (async () => {
      const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'helmx-fixture-inner-dep-'));
      try {
        const innerSrc = path.join(scratch, 'src');
        await fsp.mkdir(innerSrc, { recursive: true });
        await Promise.all([
          fsp.writeFile(
            path.join(innerSrc, 'package.json'),
            `${JSON.stringify({ name: 'fixture-inner-dep', version: '1.0.0', type: 'module', main: 'index.js' }, null, 2)}\n`,
          ),
          fsp.writeFile(path.join(innerSrc, 'index.js'), 'export const marker = "inner-dep";\n'),
        ]);
        const archivePath = path.join(scratch, 'fixture-inner-dep.tgz');
        await tar.create(
          { cwd: innerSrc, file: archivePath, gzip: true, portable: true, prefix: 'package' },
          ['package.json', 'index.js'],
        );
        return await fsp.readFile(archivePath);
      } finally {
        await fsp.rm(scratch, { recursive: true, force: true }).catch(() => undefined);
      }
    })();
  }
  return cachedInnerDepTgz;
}

/**
 * Materialize a fake payload package directory (package.json + manifest.json + start.mjs + mode).
 * A real inner `file:./fixture-inner-dep.tgz` archive is always bundled (mirroring the real
 * payload's `@helmx/*: file:./<pkg>.tgz` layout) so every staging path exercises the
 * unpack-then-install ordering; `dependencies` adds extra entries (golden nested-dep fixtures).
 */
export async function writeFakePayload(options: FakePayloadOptions): Promise<string> {
  const { dir, pkgName, version } = options;
  const mode = options.mode ?? 'ok';
  const [innerDepBytes] = await Promise.all([
    getInnerDepTarballBytes(),
    fsp.mkdir(dir, { recursive: true }),
  ]);
  await Promise.all([
    fsp.writeFile(path.join(dir, 'fixture-inner-dep.tgz'), innerDepBytes),
    fsp.writeFile(
      path.join(dir, 'package.json'),
      `${JSON.stringify(
        {
          name: pkgName,
          version,
          private: true,
          dependencies: {
            'fixture-inner-dep': 'file:./fixture-inner-dep.tgz',
            ...(options.dependencies ?? {}),
          },
        },
        null,
        2,
      )}\n`,
    ),
    fsp.writeFile(
      path.join(dir, 'manifest.json'),
      `${JSON.stringify(
        {
          formatVersion: 1,
          name: pkgName,
          version,
          builtAt: new Date().toISOString(),
          nodeEngines: options.nodeEngines ?? '>=18.0.0',
          entries: { launcher: 'start.mjs' },
          entryChecksums: { launcher: '0'.repeat(64) },
        },
        null,
        2,
      )}\n`,
    ),
    fsp.writeFile(path.join(dir, 'payload-mode.txt'), mode, 'utf8'),
    fsp.writeFile(path.join(dir, 'start.mjs'), START_MJS, 'utf8'),
  ]);
  return dir;
}

/** Pack a fixture payload directory into a real npm tarball (`npm pack`); returns its path. */
export async function packPayloadTarball(payloadDir: string): Promise<string> {
  // Shell-free npm invocation through the engine's resolution: on Windows `npm` is a `.cmd` shim
  // that `spawn` refuses without a shell (`spawn npm ENOENT`), so `node npm-cli.js` is used there.
  const npm = resolveNpmCommand();
  const result = await new Promise<{ code: number | null; error?: Error; stdout: string; stderr: string }>(
    (resolve) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      const child = spawn(npm.command, [...npm.args, 'pack', '--json', '--silent'], { cwd: payloadDir, shell: false });
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      const finish = (code: number | null, error?: Error): void => {
        if (settled) return;
        settled = true;
        resolve({ code, error, stdout, stderr });
      };
      child.on('error', (error) => finish(null, error));
      child.on('close', (code) => finish(code));
    },
  );
  if (result.error !== undefined || result.code !== 0) {
    throw new Error(
      `npm pack failed (${payloadDir}): ${result.error?.message ?? `exit ${result.code}`}\n${result.stderr}`,
    );
  }
  const parsed = JSON.parse(result.stdout) as Array<{ filename: string }>;
  const filename = parsed[0]?.filename;
  if (filename === undefined) throw new Error(`npm pack returned no filename: ${result.stdout}`);
  return path.join(payloadDir, filename);
}

/** Pack a fixture payload directory into a real `package/`-rooted tgz in-process (fast, cached per dir). */
export function fixtureTarballPacker(): (payloadDir: string) => Promise<string> {
  const cache = new Map<string, Promise<string>>();
  return (payloadDir: string) => {
    let packed = cache.get(payloadDir);
    if (packed === undefined) {
      const dest = path.join(path.dirname(payloadDir), `packed-${path.basename(payloadDir)}.tgz`);
      packed = new Promise<string>((resolve, reject) => {
        tar.c(
          { gzip: true, file: dest, prefix: 'package', C: payloadDir, portable: true },
          readdirSync(payloadDir),
          (error) => {
            if (error !== undefined && error !== null) reject(new Error(`fixture tar pack failed: ${error.message}`));
            else resolve(dest);
          },
        );
      });
      cache.set(payloadDir, packed);
    }
    return packed;
  };
}

/** sha512 SRI string of a file (`sha512-<base64>`, matching npm dist.integrity). */
export function sriOf(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    fsp
      .readFile(file)
      .then((bytes) => resolve(`sha512-${createHash('sha512').update(bytes).digest('base64')}`))
      .catch(reject);
  });
}

/** Grab a free TCP port (bind :0, read the port, release). */
export async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : undefined;
      server.close(() => {
        if (port === undefined) reject(new Error('failed to reserve a free port'));
        else resolve(port);
      });
    });
  });
}

export function captureIo(env: NodeJS.ProcessEnv = {}) {
  let out = '';
  let err = '';
  const io: LauncherIo = {
    env,
    out: (text) => {
      out += text;
    },
    err: (text) => {
      err += text;
    },
  };
  return { io, outText: () => out, errText: () => err };
}

/** GET a JSON endpoint from a running fake hub (retries until responsive or budget expires). */
export async function getJson(port: number, pathname: string, timeoutMs = 10_000): Promise<unknown> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}${pathname}`);
      if (res.ok) return await res.json();
    } catch {
      // not listening yet
    }
    if (Date.now() >= deadline) throw new Error(`GET :${port}${pathname} did not answer within ${timeoutMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Wait until a pid exits (or fail after the budget); used to assert launcher cleanup. */
export async function waitUntilDead(pid: number, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    if (Date.now() >= deadline) throw new Error(`pid ${pid} still alive after ${timeoutMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Spawn a bare long-lived node process (an "alien" pid for identity-refusal tests). */
export function spawnAlienProcess(): number {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], {
    stdio: 'ignore',
    detached: true,
  });
  child.unref();
  if (child.pid === undefined) throw new Error('failed to spawn alien process');
  return child.pid;
}

export interface FakeCoreOptions {
  pkgName: string;
  latest: string;
  /** version → fixture payload directory served by the fake registry. */
  payloads: Map<string, string>;
  /** Per-dist-tag latest overrides (e.g. `{ beta: '2.0.0-beta.1' }`); falls back to `latest`. */
  latestByTag?: Record<string, string>;
  failLatest?: Error;
  failDownload?: Error;
  failNpm?: Error;
}

export interface FakeUpdateCore extends HubUpdateCore {
  npmCalls: string[][];
  /** dist-tags observed through `fetchLatestVersion` (asserts channel routing). */
  tagsSeen: string[];
}

/**
 * Port-shaped fake: `fetchLatestVersion`/`downloadVerifiedTarball`/`runNpm` are stubbed against
 * fixture payloads; `stageRelease` delegates to the REAL engine adapter so staging semantics
 * (`.complete` markers, cache reuse, staging cleanup) are the production ones. Downloads serve a
 * REAL `package/`-rooted tarball of the fixture (the production staging unpacks it for real and
 * runs the payload self-check from the unpacked root); the fake `runNpm` records the call and
 * installs nothing — fixture payloads carry no installable dependencies.
 */
export function createFakeCore(options: FakeCoreOptions): FakeUpdateCore {
  const pack = fixtureTarballPacker();
  const real = defaultHubUpdateCore();
  const core: FakeUpdateCore = {
    npmCalls: [],
    tagsSeen: [],
    async fetchLatestVersion(_pkgName, fetchOptions) {
      if (options.failLatest !== undefined) throw options.failLatest;
      const tag = fetchOptions?.tag ?? 'latest';
      core.tagsSeen.push(tag);
      return options.latestByTag?.[tag] ?? options.latest;
    },
    async downloadVerifiedTarball(_registryUrl, _pkgName, version, destPath) {
      if (options.failDownload !== undefined) throw options.failDownload;
      const source = options.payloads.get(version);
      if (source === undefined) throw new Error(`fake registry: no payload fixture for ${version}`);
      await fsp.mkdir(path.dirname(destPath), { recursive: true });
      await fsp.copyFile(await pack(source), destPath);
    },
    async runNpm(args, cwd) {
      core.npmCalls.push([...args]);
      if (options.failNpm !== undefined) throw options.failNpm;
      if (args[0] !== 'install') throw new Error(`fake npm: unsupported command ${args[0]}`);
      if (args[1] !== undefined && !args[1]!.startsWith('--')) {
        throw new Error(`fake npm: unexpected positional argument ${args[1]}`);
      }
      // Ref-less install (the production extractor already unpacked the payload at cwd):
      // complete the inner file: dependencies by unpacking every payload-root *.tgz into
      // node_modules/<basename> — what `npm install` does for `file:./<name>.tgz` deps.
      const target = path.join(cwd, 'node_modules');
      await fsp.mkdir(target, { recursive: true });
      for (const entry of await fsp.readdir(cwd)) {
        if (!entry.endsWith('.tgz')) continue;
        const depDir = path.join(target, entry.slice(0, -'.tgz'.length));
        await fsp.mkdir(depDir, { recursive: true });
        await tar.extract({ f: path.join(cwd, entry), cwd: depDir, strip: 1 });
      }
    },
    stageRelease(root, version, extractor, stageOptions) {
      return real.stageRelease(root, version, extractor, stageOptions);
    },
  };
  return core;
}

export interface FakeRegistry {
  registryUrl: string;
  /** Map an explicit version to a packed tarball (call before staging that version). */
  serve(version: string, tarballPath: string, options?: { integrity?: string }): Promise<void>;
  fetchImpl: typeof fetch;
}

/**
 * Fake npm registry over the `fetchFn` seam: serves `<registry>/<pkg>/latest`,
 * `<registry>/<pkg>/<version>` (with a sha512 `dist.integrity`), and the tarball bytes. The
 * optional `integrity` override feeds tampering tests through the real verification chain.
 * Used with the REAL update core for golden-path staging through the production extractor.
 */
export async function createFakeRegistry(pkgName: string, latest: string): Promise<FakeRegistry> {
  const registryUrl = 'https://registry.fake.local';
  const tarballs = new Map<string, { file: string; integrity?: string }>();
  const fetchImpl: typeof fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    const tarballMatch = /\/tarball\/([^/]+)$/.exec(url);
    if (tarballMatch !== null) {
      const served = tarballs.get(decodeURIComponent(tarballMatch[1]!));
      if (served === undefined) return new Response('no such tarball', { status: 404 });
      const bytes = await fsp.readFile(served.file);
      return new Response(new Uint8Array(bytes), { status: 200 });
    }
    if (url.endsWith('/latest')) {
      return Response.json({ name: pkgName, version: latest });
    }
    const exactMatch = new RegExp(`/([^/]+)/([0-9][^/]*)$`).exec(url.replace(registryUrl, ''));
    if (exactMatch !== null) {
      const version = exactMatch[2]!;
      const served = tarballs.get(version);
      if (served === undefined) return new Response('version not found', { status: 404 });
      return Response.json({
        name: pkgName,
        version,
        dist: {
          integrity: served.integrity ?? (await sriOf(served.file)),
          tarball: `${registryUrl}/tarball/${encodeURIComponent(version)}`,
        },
      });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  return {
    registryUrl,
    async serve(version, tarballPath, options) {
      tarballs.set(version, { file: tarballPath, ...(options?.integrity !== undefined ? { integrity: options.integrity } : {}) });
    },
    fetchImpl,
  };
}

/**
 * Nested-dependency golden payload: a real `npm pack` artifact whose package.json depends on a
 * bundled `file:./<dep>.tgz` — the shape `npm install <outer.tgz>` cannot resolve (#88). Packs a
 * tiny `@fake/dep` once per call and bundles it into the payload archive.
 */
export async function prepareNestedDepPayload(root: string, version: string, pkgName: string): Promise<string> {
  const depDir = path.join(root, 'dep-pkg');
  await fsp.mkdir(depDir, { recursive: true });
  await fsp.writeFile(
    path.join(depDir, 'package.json'),
    `${JSON.stringify({ name: '@fake/dep', version: '1.0.0', main: 'index.js' }, null, 2)}\n`,
  );
  await fsp.writeFile(path.join(depDir, 'index.js'), `export const marker = 'dep-of-${version}';\n`, 'utf8');
  const depTarball = await packPayloadTarball(depDir);
  const depTgzName = path.basename(depTarball);
  const payloadDir = path.join(root, `nested-payload-${version}`);
  await writeFakePayload({
    dir: payloadDir,
    pkgName,
    version,
    dependencies: { '@fake/dep': `file:./${depTgzName}` },
  });
  await fsp.copyFile(depTarball, path.join(payloadDir, depTgzName));
  return await packPayloadTarball(payloadDir);
}

/** Best-effort cleanup helper for test-scoped hub processes (never throws). */
export function cleanupPid(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    killProcessTree(pid);
  } catch {
    // already gone
  }
}

/**
 * `stopHubGraceful` for fixtures that expose no control channel, with the control-record probe pinned
 * to a test-local directory (`<root>/control-probe-data-dir`, never created): a pid/launch record
 * without `dataDir` would otherwise resolve the Hub data directory from `io.env`, which under a
 * sanitized host env is the developer's real `~/.helmx` — whose `hub-control.json` must never decide
 * a test. A record carrying an explicit `dataDir` keeps its own directory (`stopHubGracefulLocked`
 * prefers the record over the environment).
 */
export function stopFixtureHub(root: string, io: LauncherIo, options?: StopHubOptions): Promise<GracefulStopResult> {
  return stopHubGraceful(root, { ...io, env: { ...io.env, HELMX_DATA_DIR: path.join(root, 'control-probe-data-dir') } }, options);
}

/**
 * Stop a fixture hub the launcher started and assert the platform's stop contract.
 *
 * The fixture payload exposes no control channel, so `stopFixtureHub` always lands in the
 * pid-proof fallback (`via: 'pid-proof'`), which only signals a pid whose Linux `/proc` start time
 * still matches its record. Elsewhere (macOS/Windows) the record carries no proof and the launcher
 * must refuse (`hub_identity_unverifiable`) and leave the process untouched; the helper then does
 * what the refusal advises (stop it directly, drop the record) so later starts are not blocked.
 * Both paths end with the process dead and no pid record left behind.
 */
export async function stopStartedFixtureHub(root: string, io: LauncherIo, pid: number): Promise<void> {
  if (process.platform === 'linux') {
    const stopped = await stopFixtureHub(root, io);
    assert.equal(stopped.wasRunning, true);
    assert.equal(stopped.via, 'pid-proof');
    assert.equal(stopped.escalated, false);
    assert.equal(stopped.pid, pid);
    await waitUntilDead(pid);
    assert.equal(await readPidRecord(root), null);
    return;
  }
  await assert.rejects(stopFixtureHub(root, io), (error: unknown) => {
    assert.ok(error instanceof UsageError);
    assert.equal(error.code, 'hub_identity_unverifiable');
    return true;
  });
  process.kill(pid, 0); // untouched by the refusal
  const record = await readPidRecord(root);
  assert.ok(record !== null && record.pid === pid, 'the refusal keeps the pid record for manual verification');
  cleanupPid(pid);
  await waitUntilDead(pid);
  await removePidFileIfMatch(root, record);
  assert.equal(await readPidRecord(root), null);
}
