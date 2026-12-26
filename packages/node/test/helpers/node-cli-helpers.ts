import assert from 'node:assert/strict';
import { existsSync, statSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import process from 'node:process';
import { Duplex, PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import type { TestContext } from 'vitest';
import type { RpcResult } from '@helmx/protocol';
import { createNodeDaemon, type NodeDaemonOptions } from '../../src/daemon/index.js';
import { sanitizedHostEnv, useTempDir as makeDir, waitFor as kitWaitFor, type CleanupRegistrar } from '@helmx/test-kit/node';
import { defaultSpawnDaemon, runNodeCli, runNodeCliEntry, type NodeCliIo } from '../../src/cli.js';
import { createNodeEnvRpcServer, type NodeEnvRpcServer } from '../../src/daemon/env-rpc-server.js';
export { openTokenHub, type TokenHubFixture } from './fake-hub.js';

export interface Captured { out: string; err: string; code: number; }
export interface PidRecord { pid: number; instanceId: string; endpoint: string; }

export const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url));
export const SRC_CLI_ENTRY = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));
export const DIST_CLI_ENTRY = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
export const TSX_TSCONFIG_PATH = path.join(REPO_ROOT, 'tsconfig.dev.json');
export const USE_DIST_CLI =
  existsSync(DIST_CLI_ENTRY) &&
  existsSync(path.join(REPO_ROOT, 'packages/protocol/dist/index.js')) &&
  existsSync(path.join(REPO_ROOT, 'packages/env-io/dist/index.js')) &&
  statSync(DIST_CLI_ENTRY).mtimeMs >= statSync(SRC_CLI_ENTRY).mtimeMs;

export const distAwareSpawnDaemon: NonNullable<NodeCliIo['spawnDaemon']> = (options) =>
  !USE_DIST_CLI || options.args[0] !== SRC_CLI_ENTRY
    ? defaultSpawnDaemon(options)
    : defaultSpawnDaemon({ ...options, args: [DIST_CLI_ENTRY, ...options.args.slice(1)], execArgv: [] });

export async function runCli(argv: string[], io: Partial<NodeCliIo> = {}): Promise<Captured> {
  let out = '', err = '';
  const code = await runNodeCli(argv, {
    env: sanitizedHostEnv(),
    out: (t) => (out += t),
    err: (t) => (err += t),
    ...(USE_DIST_CLI && io.spawnDaemon === undefined ? { spawnDaemon: distAwareSpawnDaemon } : {}),
    ...io,
  });
  return { out, err, code };
}

export async function cliOk<T = Record<string, unknown>>(argv: string[], io: Partial<NodeCliIo> = {}): Promise<T> {
  const r = await runCli(argv, io);
  assert.equal(r.code, 0, r.err || r.out);
  return JSON.parse(r.out) as T;
}

export async function cliFail(argv: string[], io: Partial<NodeCliIo> = {}): Promise<{ code: string; message: string; raw: Captured }> {
  const r = await runCli(argv, io);
  assert.equal(r.code, 1, `expected failure: out=${r.out} err=${r.err}`);
  return { ...(JSON.parse(r.err) as { error: { code: string; message: string } }).error, raw: r };
}

export async function runCliEntry(argv: string[], io: Parameters<typeof runNodeCliEntry>[1] = {}): Promise<Captured> {
  let out = '', err = '';
  const code = await runNodeCliEntry(argv, { env: sanitizedHostEnv(), out: (t) => (out += t), err: (t) => (err += t), ...io });
  return { out, err, code };
}

export const realIsAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

export const waitFor = (cond: () => boolean | Promise<boolean>, timeoutMs: number, what: string, intervalMs = 25): Promise<void> =>
  kitWaitFor(cond, { timeoutMs, intervalMs, message: `wait timed out: ${what}` });

export function openDaemonDir(t: TestContext, prefix: string): string {
  const dir = makeDir(t, prefix);
  t.onTestFinished(async () => { await runCli(['stop', '--data-dir', dir, '--json']).catch(() => undefined); });
  return dir;
}

type EnvRpcOptions = Omit<Parameters<typeof createNodeEnvRpcServer>[0], 'defaultCwd'>;

export function openEnvRpcServer(
  t: CleanupRegistrar,
  prefixOrOptions: string | EnvRpcOptions = 'helmx-node-rpc-',
  options: EnvRpcOptions = {},
) {
  const dir = makeDir(t, typeof prefixOrOptions === 'string' ? prefixOrOptions : 'helmx-node-rpc-');
  return { dir, server: openEnvRpcAt(t, dir, typeof prefixOrOptions === 'string' ? options : prefixOrOptions) };
}

export function openEnvRpcAt(t: CleanupRegistrar, defaultCwd: string, options: EnvRpcOptions = {}): NodeEnvRpcServer {
  const server = createNodeEnvRpcServer({ defaultCwd, ...options });
  t.onTestFinished(() => server.dispose().catch(() => undefined));
  return server;
}

export async function writePidFile(dir: string, record: PidRecord): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'node.pid'), `${JSON.stringify(record)}\n`, 'utf8');
}

export function duplexPair(): [Duplex, Duplex] {
  const a = new PassThrough(), b = new PassThrough();
  return [Duplex.from({ readable: a, writable: b }), Duplex.from({ readable: b, writable: a })];
}

function applyEnv(overrides: Record<string, string | undefined>): () => void {
  const prev = Object.entries(overrides).map(([k]) => [k, Object.hasOwn(process.env, k) ? process.env[k] : undefined] as const);
  for (const [k, v] of Object.entries(overrides)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  return () => { for (const [k, v] of prev) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
}

export const saveEnv = (t: CleanupRegistrar, overrides: Record<string, string | undefined>): void => {
  t.onTestFinished(applyEnv(overrides));
};

export function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => T): T {
  const restore = applyEnv(overrides);
  try {
    const res = fn();
    if (res instanceof Promise) return res.finally(restore) as T;
    restore();
    return res;
  } catch (e) { restore(); throw e; }
}

export async function startTcpServer(
  t: CleanupRegistrar | undefined,
  onConn: (socket: net.Socket) => void,
): Promise<{ port: number; sockets: Set<net.Socket>; close(): Promise<void> }> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((s) => { sockets.add(s); s.on('error', () => undefined); s.once('close', () => sockets.delete(s)); onConn(s); });
  await new Promise<void>((res, rej) => { server.once('error', rej); server.listen(0, '127.0.0.1', () => res()); });
  const close = () => new Promise<void>((res) => { for (const s of sockets) s.destroy(); server.close(() => res()); });
  t?.onTestFinished(close);
  return { port: (server.address() as net.AddressInfo).port, sockets, close };
}

export async function reservePort(): Promise<number> {
  const probe = http.createServer();
  await new Promise<void>((res) => probe.listen(0, '127.0.0.1', res));
  const { port } = probe.address() as net.AddressInfo;
  await new Promise<void>((res) => probe.close(() => res()));
  return port;
}

export async function startWsServer(t: CleanupRegistrar, onConn?: (ws: WebSocket) => void): Promise<{ wss: WebSocketServer; port: number; wsUrl: string }> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  if (onConn) wss.on('connection', onConn);
  await new Promise<void>((res) => wss.once('listening', res));
  const { port } = wss.address() as net.AddressInfo;
  t.onTestFinished(async () => { for (const c of wss.clients) c.terminate(); await new Promise<void>((res) => wss.close(() => res())); });
  return { wss, port, wsUrl: `ws://127.0.0.1:${port}` };
}

export async function seedStagedRelease(
  dataDir: string,
  version: string,
  opts: { pkgName?: string; origin?: 'extractor' | 'npm'; withBinDir?: boolean; candidateName?: string } = {},
): Promise<{ candidateDir: string; nodePkgDir: string; entryPath: string }> {
  const pkgName = opts.pkgName ?? '@helmx/node';
  const versionRoot = path.join(dataDir, 'releases', version);
  const candidateDir = path.join(versionRoot, opts.candidateName ?? 'seeded');
  const nodePkgDir = path.join(candidateDir, 'node_modules', ...pkgName.split('/'));
  await fs.mkdir(path.join(nodePkgDir, 'dist'), { recursive: true });
  const cliBinDir = path.join(candidateDir, 'node_modules', '.bin');
  if (opts.withBinDir) await fs.mkdir(cliBinDir, { recursive: true });
  const entryPath = path.join(nodePkgDir, 'dist', 'cli.js');
  await fs.writeFile(entryPath, '#!/usr/bin/env node\n', 'utf8');
  await fs.writeFile(path.join(nodePkgDir, 'package.json'), JSON.stringify({ name: pkgName, version }), 'utf8');
  await fs.writeFile(path.join(versionRoot, '.complete'), JSON.stringify({
    version, candidateDir, entries: { entryPath, ...(opts.withBinDir ? { cliBinDir } : {}) },
    completedAt: new Date().toISOString(), origin: opts.origin ?? 'extractor',
  }), 'utf8');
  return { candidateDir, nodePkgDir, entryPath };
}

export async function rpcValue<T>(response: Promise<RpcResult<T>>) {
  const result = await response;
  assert.ok(result.ok, result.ok ? undefined : `${result.error.code}: ${result.error.message}`);
  return result.value;
}

export async function openDaemon(t: CleanupRegistrar, options: NodeDaemonOptions) {
  const daemon = await createNodeDaemon(options);
  t.onTestFinished(() => daemon.close());
  return daemon;
}

export function assertRpcErr(res: { ok: boolean; error?: { code: string; message?: string } }, code: string, msgPattern?: RegExp, label?: string): void {
  assert.equal(res.ok, false, label);
  assert.equal(res.error?.code, code, label);
  if (msgPattern) assert.match(res.error?.message ?? '', msgPattern, label);
}
