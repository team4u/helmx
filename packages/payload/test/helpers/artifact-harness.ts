import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { list as tarList } from 'tar';
import type { PluginHost, PluginHostBackend } from '@helmx/kernel';

export const payloadPkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const repoRoot = path.resolve(payloadPkgRoot, '../..');
export const stagingDir = path.join(payloadPkgRoot, 'dist');
export const CLI = {
  kind: 'cli', dir: path.join(payloadPkgRoot, 'dist-cli'), name: process.env.HELMX_CLI_PACKAGE ?? '@helmx/cli',
  bin: 'helmx', entry: 'index.js', usage: /Usage: helmx <command>/, timeout: 120_000,
} as const;
export const NODE = {
  kind: 'node', dir: path.join(payloadPkgRoot, 'dist-node'), name: process.env.HELMX_NODE_PACKAGE ?? '@helmx/node',
  bin: 'helmx-node', entry: 'dist/cli.js', usage: /Usage: helmx-node <command>/, timeout: 180_000,
} as const;
type Bundle = typeof CLI | typeof NODE;
const bundleFiles = (bundle: Bundle) => ['LICENSE', 'THIRD_PARTY_NOTICES.md', bundle.entry];
export const ARCHIVED_PKGS = [
  'hub', 'hub-http', 'kernel', 'platform', 'plugins', 'plugin-build', 'envfabric', 'env-io', 'protocol',
] as const;

export interface PayloadManifest {
  formatVersion: number; name: string; version: string; builtAt: string;
  nodeEngines: string; entries: Record<string, string>; entryChecksums: Record<string, string>;
}

export const readJson = <T = Record<string, any>>(file: string): T => JSON.parse(readFileSync(file, 'utf-8')) as T;
export const sha256 = (input: string | Buffer) => createHash('sha256').update(Buffer.isBuffer(input) ? input : readFileSync(input)).digest('hex');
export const isExcludedRuntimeDistFile = (rel: string): boolean => /\.(?:js\.map|d\.ts|d\.ts\.map|gz)$/.test(rel);

export function makeTestTempDir(t: { onTestFinished: (fn: () => void) => void }, prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  assert.ok(!dir.startsWith(`${repoRoot}${path.sep}`), `temp dir must be outside repo, got ${dir}`);
  return dir;
}

export function envWithoutNodePath(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  delete env.NODE_PATH;
  return env;
}

export function runCommand(cmd: string, args: string[], cwd: string, timeout: number, extraEnv: Record<string, string> = {}) {
  const { HELMX_CLEAN_DIST: _ambientCleanDist, ...baseEnv } = process.env;
  const res = spawnSync(cmd, args, { cwd, timeout, encoding: 'utf8', env: { ...baseEnv, ...extraEnv } });
  assert.equal(res.status, 0, `command failed: ${cmd} ${args.join(' ')} (cwd=${cwd})\nstdout: ${res.stdout ?? ''}\nstderr: ${res.stderr ?? ''}`);
  return res;
}

export const spawnNode = (args: string[], opts: { cwd: string; env?: NodeJS.ProcessEnv; timeout?: number }) =>
  spawnSync(process.execPath, args, { encoding: 'utf8', timeout: opts.timeout ?? 50_000, cwd: opts.cwd, env: opts.env });

export function extractTar(tgz: string, dest: string, cwd: string, timeout = 30_000): void {
  mkdirSync(dest, { recursive: true });
  runCommand('tar', ['-xzf', tgz, '-C', dest, '--strip-components=1'], cwd, timeout);
}

export const tgzCache = new Map<string, { members: string[]; files: Map<string, Buffer> }>();

export function readTgzArchive(tgz: string): { members: string[]; files: Map<string, Buffer> } {
  const parsed = tgzCache.get(tgz);
  if (parsed !== undefined) return parsed;
  const members: string[] = [];
  const files = new Map<string, Buffer>();
  tarList({
    file: tgz, sync: true,
    onReadEntry(entry) {
      members.push(entry.path);
      if (entry.type !== 'File') return;
      const chunks: Buffer[] = [];
      entry.on('data', (c: Buffer) => chunks.push(c));
      entry.on('end', () => files.set(entry.path, Buffer.concat(chunks)));
    },
  });
  const archive = { members, files };
  tgzCache.set(tgz, archive);
  return archive;
}

export const tgzMembers = (tgz: string): string[] => readTgzArchive(tgz).members;
export function tarMemberBytes(tgz: string, member: string): Buffer {
  const bytes = readTgzArchive(tgz).files.get(member);
  assert.ok(bytes !== undefined, `tar member not found in ${tgz}: ${member}`);
  return bytes;
}

export function manifestEntryBytes(rel: string): Buffer {
  const prefix = 'node_modules/@helmx/';
  if (!rel.startsWith(prefix)) return readFileSync(path.join(stagingDir, rel));
  const [pkg, ...parts] = rel.slice(prefix.length).split('/');
  return tarMemberBytes(path.join(stagingDir, `${pkg}.tgz`), `package/${parts.join('/')}`);
}

export function packArtifact(srcDir: string, outsideRoot: string): string {
  const packDir = path.join(outsideRoot, 'pack');
  mkdirSync(packDir, { recursive: true });
  const packInfo = JSON.parse(runCommand('npm', ['pack', '--json', '--pack-destination', packDir], srcDir, 120_000).stdout) as Array<{ filename: string }>;
  assert.equal(packInfo.length, 1, `expected a single tarball: ${JSON.stringify(packInfo)}`);
  const tgz = path.join(packDir, packInfo[0]!.filename);
  assert.ok(existsSync(tgz));
  return tgz;
}

export function assertTarballLayout(
  tgz: string, cwd: string, requiredMembers: string[],
  opts: { forbidNodeModules?: boolean; checkNoDotDot?: boolean; minMembers?: number } = {},
): string[] {
  const members = runCommand('tar', ['-tzf', tgz], cwd, 30_000).stdout.split('\n').filter(Boolean);
  if (opts.minMembers !== undefined) assert.ok(members.length > opts.minMembers, `too few tarball members: ${members.length}`);
  for (const m of members) {
    assert.ok(m.startsWith('package/'), `tarball member escapes package/ prefix: ${m}`);
    if (opts.checkNoDotDot) assert.ok(!m.split('/').includes('..'), `tarball member contains ..: ${m}`);
  }
  for (const must of requiredMembers) assert.ok(members.includes(must), `tarball is missing ${must}`);
  if (opts.forbidNodeModules) assert.ok(!members.some((m) => m.includes('node_modules')), 'tarball must not carry node_modules');
  return members;
}

export function installGlobalTarball(tgz: string, outsideRoot: string, bundle: Bundle) {
  const prefix = path.join(outsideRoot, 'global-prefix');
  runCommand('npm', ['install', '-g', tgz, '--prefix', prefix, '--no-audit', '--no-fund'], outsideRoot, bundle.timeout);
  const binPath = path.join(prefix, 'bin', bundle.bin);
  assert.ok(existsSync(binPath), `npm install -g must create ${bundle.bin} bin link under ${prefix}/bin`);
  return { binPath, installed: path.join(prefix, 'lib', 'node_modules', ...bundle.name.split('/')) };
}

export function assertSingleFileArtifactPkg(artifact: Bundle) {
  const { dir, name: expectedName, entry: entryRel } = artifact;
  const [pkg, payloadPkg, rootPkg] = [readJson(path.join(dir, 'package.json')), readJson(path.join(payloadPkgRoot, 'package.json')), readJson(path.join(repoRoot, 'package.json'))];
  assert.deepEqual({ name: pkg.name, version: pkg.version, type: pkg.type, engines: pkg.engines.node }, { name: expectedName, version: payloadPkg.version, type: 'module', engines: rootPkg.engines?.node ?? '>=24.12.0' });
  const bundle = readFileSync(path.join(dir, entryRel), 'utf-8');
  assert.ok(bundle.startsWith('#!/usr/bin/env node') && !/workspace:/.test(bundle), 'bundle must keep shebang and avoid workspace: specifiers');
  for (const match of bundle.matchAll(/import\(\s*['"](@helmx\/[^'"]+)['"]/g)) assert.fail(`dynamic workspace import: ${match[1]}`);
  assert.deepEqual((pkg.files as string[]).slice().sort(), bundleFiles(artifact));
  for (const file of pkg.files as string[]) assert.ok(existsSync(path.join(dir, file)), `files whitelist entry missing: ${file}`);
  return pkg;
}

export function verifyGlobalTarballInstall(outsideRoot: string, bundle: Bundle) {
  const tgz = packArtifact(bundle.dir, outsideRoot);
  const files = ['package.json', ...bundleFiles(bundle)].map(file => `package/${file}`);
  assertTarballLayout(tgz, outsideRoot, files, { forbidNodeModules: true });
  const { binPath, installed } = installGlobalTarball(tgz, outsideRoot, bundle);
  assert.ok(existsSync(path.join(installed, bundle.entry)));
  const modules = path.join(installed, 'node_modules');
  const env = envWithoutNodePath({ HELMX_DATA_DIR: path.join(outsideRoot, 'data') });
  if (bundle.kind === 'cli') {
    assert.ok(!existsSync(modules), 'zero-dep CLI must not create node_modules');
    env.HELMX_HUB_URL = 'http://127.0.0.1:1';
  } else {
    const pkg = readJson(path.join(bundle.dir, 'package.json'));
    for (const [name, spec] of Object.entries<string>(pkg.dependencies)) {
      assert.equal(readJson(path.join(modules, name, 'package.json')).version, spec);
    }
  }
  const res = spawnSync(binPath, ['--help'], { cwd: outsideRoot, encoding: 'utf8', timeout: 50_000, env });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, bundle.usage);
}

export const freePort = (): Promise<number> => new Promise((resolve, reject) => {
  const server = net.createServer().once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const port = (server.address() as net.AddressInfo).port;
    server.close(() => resolve(port));
  });
});

export function walkFiles(rootDir: string, prefix = ''): string[] {
  const out = readdirSync(rootDir, { withFileTypes: true }).flatMap((ent) => {
    const rel = prefix === '' ? ent.name : `${prefix}/${ent.name}`;
    return ent.isDirectory() ? walkFiles(path.join(rootDir, ent.name), rel) : [rel];
  });
  return prefix === '' ? out.sort() : out;
}

export function expectedPluginSubdirs(subNames: readonly string[]): string[] {
  const builtinSrc = path.join(repoRoot, 'packages/plugins/src');
  return readdirSync(builtinSrc, { withFileTypes: true }).filter((e) => e.isDirectory())
    .flatMap((e) => subNames.filter((s) => existsSync(path.join(builtinSrc, e.name, s))).map((s) => (subNames.length === 1 ? e.name : `${e.name}/${s}`)))
    .sort();
}

export async function createInMemoryPluginHost(dataDir: string): Promise<PluginHost> {
  const { PluginHost } = await import('@helmx/kernel');
  const { createPluginHostBackendFixture, MemoryDocStore } = await import('@helmx/kernel/testing');
  const base = createPluginHostBackendFixture();
  const host: PluginHostBackend = {
    ...base, profiles: { ...base.profiles, get: async () => undefined, save: async (p) => p },
    listConversations: () => [], onEvent: () => () => {}, emitEvent: () => {},
  };
  return new PluginHost({ dataDir, docs: new MemoryDocStore(), host });
}

export async function withSpawnedHub(
  extractDir: string, dataDir: string, env: NodeJS.ProcessEnv, fn: (ctx: { port: number }) => Promise<void>,
): Promise<void> {
  mkdirSync(dataDir, { recursive: true });
  const port = await freePort();
  const child: ChildProcess = spawn(process.execPath, [path.join(extractDir, 'start.mjs'), 'start'], {
    cwd: extractDir, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32',
    env: { ...env, HELMX_PORT: String(port), HELMX_HOST: '127.0.0.1', HELMX_DATA_DIR: dataDir, HELMX_CWD: dataDir },
  });
  let [stdout, stderr] = ['', ''];
  child.stdout?.on('data', (d) => { stdout += d; });
  child.stderr?.on('data', (d) => { stderr += d; });
  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once('error', reject).once('close', (code, signal) => resolve({ code, signal }));
  });
  const waitForExit = (ms: number) => {
    let timer: NodeJS.Timeout | undefined;
    return Promise.race([exitPromise, new Promise<null>((r) => { timer = setTimeout(() => r(null), ms); })]).finally(() => clearTimeout(timer));
  };
  let exitInfo: Awaited<typeof exitPromise> | null = null;
  try {
    let probed = false;
    for (const deadline = Date.now() + 20_000; Date.now() < deadline && child.exitCode === null && child.signalCode === null; ) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/auth/status`, { signal: AbortSignal.timeout(1_000) });
        const body: unknown = await res.json();
        if (res.ok && typeof body === 'object' && body !== null) { probed = true; break; }
      } catch { /* retry while Hub boots */ }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(probed, `Hub did not pass probe within 20s\nstdout: ${stdout}\nstderr: ${stderr}`);
    await fn({ port });
  } finally {
    child.kill('SIGTERM');
    exitInfo = await waitForExit(5_000);
    if (exitInfo === null && child.pid !== undefined) {
      if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { timeout: 5_000 });
      else { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already exited */ } }
      await waitForExit(5_000);
    }
  }
  assert.ok(exitInfo, `Hub SIGTERM shutdown timed out\nstdout: ${stdout}\nstderr: ${stderr}`);
  assert.equal(exitInfo.code, 0, `Hub expected exit 0 after SIGTERM, got ${exitInfo.code} ${exitInfo.signal ?? ''}\nstdout: ${stdout}\nstderr: ${stderr}`);
  assert.match(stdout, /Helmx Hub:/);
}
