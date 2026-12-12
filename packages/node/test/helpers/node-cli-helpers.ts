import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'vitest';
import type { NodeHeartbeatInput } from '@helmx/protocol';
import { sanitizedHostEnv, useTempDir, waitFor as kitWaitFor } from '@helmx/test-kit/node';
import { defaultSpawnDaemon, runNodeCli, runNodeCliEntry, type NodeCliIo } from '../../src/cli.js';
import { createNodeEnvRpcServer, type NodeEnvRpcServer } from '../../src/daemon/env-rpc-server.js';
import { startFakeHub, type FakeHub } from './fake-hub.js';

const makeDir = useTempDir;

export interface Captured {
  out: string;
  err: string;
  code: number;
}

export const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url));
export const SRC_CLI_ENTRY = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));
export const DIST_CLI_ENTRY = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
export const TSX_TSCONFIG_PATH = path.join(REPO_ROOT, 'tsconfig.dev.json');
export const USE_DIST_CLI =
  existsSync(DIST_CLI_ENTRY) &&
  existsSync(path.join(REPO_ROOT, 'packages/protocol/dist/index.js')) &&
  existsSync(path.join(REPO_ROOT, 'packages/env-io/dist/index.js')) &&
  statSync(DIST_CLI_ENTRY).mtimeMs >= statSync(SRC_CLI_ENTRY).mtimeMs;

export const distAwareSpawnDaemon: NonNullable<NodeCliIo['spawnDaemon']> = (options) => {
  if (!USE_DIST_CLI || options.args[0] !== SRC_CLI_ENTRY) return defaultSpawnDaemon(options);
  return defaultSpawnDaemon({ ...options, args: [DIST_CLI_ENTRY, ...options.args.slice(1)], execArgv: [] });
};

export async function runCli(argv: string[], io: Partial<NodeCliIo> = {}): Promise<Captured> {
  let out = '';
  let err = '';
  const code = await runNodeCli(argv, {
    env: sanitizedHostEnv(),
    out: (text) => (out += text),
    err: (text) => (err += text),
    ...(USE_DIST_CLI && io.spawnDaemon === undefined ? { spawnDaemon: distAwareSpawnDaemon } : {}),
    ...io,
  });
  return { out, err, code };
}

export async function runCliEntry(
  argv: string[],
  io: Parameters<typeof runNodeCliEntry>[1] = {},
): Promise<Captured> {
  let out = '';
  let err = '';
  const code = await runNodeCliEntry(argv, {
    env: sanitizedHostEnv(),
    out: (text) => (out += text),
    err: (text) => (err += text),
    ...io,
  });
  return { out, err, code };
}

export const realIsAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export const waitFor = (
  condition: () => boolean | Promise<boolean>,
  timeoutMs: number,
  what: string,
  intervalMs = 25,
): Promise<void> => kitWaitFor(condition, { timeoutMs, intervalMs, message: `wait timed out: ${what}` });

export interface TokenHubFixture extends FakeHub {
  setExpectedToken(next: string): void;
  heartbeatInputs(): NodeHeartbeatInput[];
}

export async function openTokenHub(
  t: TestContext,
  options: { expectedToken: string; reject?: boolean; heartbeatMs?: number; port?: number },
): Promise<TokenHubFixture> {
  let expectedToken = options.expectedToken;
  const hub = await startFakeHub({
    port: options.port,
    local: {
      register: (input) =>
        options.reject || input.token !== expectedToken
          ? { ok: false, heartbeatMs: 0, reason: 'invalid token' }
          : { ok: true, heartbeatMs: options.heartbeatMs ?? 60_000 },
      heartbeat: () => true,
      onEnvExecOutput: () => {},
    },
  });
  t.onTestFinished(() => hub.close());
  return {
    ...hub,
    setExpectedToken: (next) => {
      expectedToken = next;
    },
    heartbeatInputs: () => hub.heartbeats.flatMap((beat) => (beat.input !== undefined ? [beat.input] : [])),
  };
}

/** Allocates a temp dataDir and stops any background daemon inside it before directory cleanup (LIFO). */
export function openDaemonDir(t: TestContext, prefix: string): string {
  const dir = makeDir(t, prefix);
  t.onTestFinished(async () => {
    await runCli(['stop', '--data-dir', dir, '--json']).catch(() => undefined);
  });
  return dir;
}

type EnvRpcOptions = Omit<Parameters<typeof createNodeEnvRpcServer>[0], 'defaultCwd'>;

export function openEnvRpcServer(
  t: TestContext,
  prefixOrOptions: string | EnvRpcOptions = 'helmx-node-rpc-',
  options: EnvRpcOptions = {},
): { dir: string; server: NodeEnvRpcServer } {
  const prefix = typeof prefixOrOptions === 'string' ? prefixOrOptions : 'helmx-node-rpc-';
  const opts = typeof prefixOrOptions === 'string' ? options : prefixOrOptions;
  const dir = makeDir(t, prefix);
  const server = createNodeEnvRpcServer({ defaultCwd: dir, ...opts });
  t.onTestFinished(() => server.dispose());
  return { dir, server };
}
