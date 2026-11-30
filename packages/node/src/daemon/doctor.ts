/**
 * Read-only node diagnostics (`helmx-node doctor`; zero disk writes, zero side effects).
 *
 * Checks:
 * 1. `identity`: `<dataDir>/node.json` exists, parses cleanly, and has `0600` permissions on POSIX;
 * 2. `privilege`: warns if running as root or with passwordless `sudo -n true` (Agent bash runs
 *    with the daemon's privileges);
 * 3. `hub`: performs a `/ws/node?nodeId=<id>` WebSocket handshake to measure RTT and closes
 *    immediately **without sending `register`** (which would evict a live daemon session).
 */

import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { WebSocket } from 'ws';
import { compareStrictSemver, isStrictSemver, type NodeInstallMode } from '@helmx/protocol';
import { checkLinuxLinger, readCurrentRelease, requireReleaseEntry } from '@helmx/env-io';
import { detectNodeInstallMode } from '../service-entry.js';
import { readNodeIdentity, resolveNodeDataDir } from './index.js';
import { getNodeVersion } from './upgrader.js';

export type NodeDoctorCheckStatus = 'ok' | 'warn' | 'error' | 'info';

export interface NodeDoctorCheck {
  id: 'identity' | 'privilege' | 'hub' | 'service' | 'release';
  status: NodeDoctorCheckStatus;
  message: string;
  details?: Record<string, unknown>;
}

export interface NodeDoctorReport {
  ok: boolean;
  dataDir: string;
  nodeId?: string;
  hubUrl?: string;
  checks: NodeDoctorCheck[];
}

export interface NodeDoctorOptions {
  dataDir?: string;
  hubUrl?: string;
  env?: NodeJS.ProcessEnv;
  /** Runtime install mode (defaults to `detectNodeInstallMode()`). */
  installMode?: NodeInstallMode;
  /** Launcher version passed during delegation for skew checks. */
  launcherVersion?: string;
  /** Test-only override for privilege checks (defaults to `process.getuid?.() === 0` / `sudo -n true`). */
  checkPrivilege?: () => Promise<{ isRoot: boolean; passwordlessSudo: boolean }>;
  /** Hub WebSocket probe timeout in ms (defaults to 5000). */
  connectTimeoutMs?: number;
  /** Test-only override for OS platform when checking systemd user lingering. */
  platform?: NodeJS.Platform;
  /** Test-only override for user home directory when locating systemd unit file. */
  serviceHome?: string;
  /** Test-only override for `/var/lib/systemd/linger`. */
  lingerDir?: string;
  /** Test-only override for username checked under `lingerDir`. */
  lingerUsername?: string;
}

const SUDO_PROBE_TIMEOUT_MS = 1_500;

/** Run `sudo -n true` non-interactively; timeouts and failures report `false`. */
async function probePasswordlessSudo(env: NodeJS.ProcessEnv): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (value: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn('sudo', ['-n', 'true'], {
        stdio: 'ignore',
        env: { ...process.env, ...env },
        windowsHide: true,
      });
    } catch {
      finish(false);
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Already exited.
      }
      finish(false);
    }, SUDO_PROBE_TIMEOUT_MS);
    child.once('error', () => finish(false));
    child.once('exit', (code) => finish(code === 0));
  });
}

/** Check `<dataDir>/node.json` existence, validity, and `0600` permissions on POSIX. */
async function checkIdentity(dataDir: string): Promise<NodeDoctorCheck & { identity: Awaited<ReturnType<typeof readNodeIdentity>> }> {
  const file = path.join(dataDir, 'node.json');
  let identity: Awaited<ReturnType<typeof readNodeIdentity>> = null;
  try {
    identity = await readNodeIdentity(dataDir);
  } catch (error) {
    return {
      id: 'identity',
      status: 'error',
      message: `node identity file is unreadable (${error instanceof Error ? error.message : String(error)}); inspect and remove ${file}, then re-bind with helmx-node service install --hub <hubUrl> --token <token> (or helmx-node start -d --hub <hubUrl> --token <token>)`,
      identity,
    };
  }
  if (identity === null) {
    return {
      id: 'identity',
      status: 'error',
      message: `node identity file not found at ${file}; bind a JOIN token first with helmx-node service install --hub <hubUrl> --token <token> (or helmx-node start -d --hub <hubUrl> --token <token>)`,
      identity,
    };
  }
  if (process.platform !== 'win32') {
    let mode: number;
    try {
      mode = (await fs.stat(file)).mode & 0o777;
    } catch (error) {
      return {
        id: 'identity',
        status: 'error',
        message: `failed to read identity file permissions (${file}): ${error instanceof Error ? error.message : String(error)}`,
        identity,
      };
    }
    if (mode !== 0o600) {
      return {
        id: 'identity',
        status: 'error',
        message: `node identity file permissions are ${mode.toString(8).padStart(3, '0')}, expected 0600 (contains secret token); fix with chmod 600 ${file}`,
        details: { nodeId: identity.nodeId, mode: mode.toString(8).padStart(3, '0') },
        identity,
      };
    }
    return {
      id: 'identity',
      status: 'ok',
      message: `node identity valid (nodeId=${identity.nodeId}, mode 0600)`,
      details: { nodeId: identity.nodeId, mode: '0600' },
      identity,
    };
  }
  return {
    id: 'identity',
    status: 'ok',
    message: `node identity valid (nodeId=${identity.nodeId})`,
    details: { nodeId: identity.nodeId },
    identity,
  };
}

/** Warn if the current user is root or has passwordless sudo. */
async function checkPrivilege(
  env: NodeJS.ProcessEnv,
  injected?: () => Promise<{ isRoot: boolean; passwordlessSudo: boolean }>,
): Promise<NodeDoctorCheck> {
  let probe: { isRoot: boolean; passwordlessSudo: boolean };
  if (injected !== undefined) {
    probe = await injected();
  } else {
    const isRoot = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() === 0;
    const passwordlessSudo = !isRoot && process.platform !== 'win32' && (await probePasswordlessSudo(env));
    probe = { isRoot, passwordlessSudo };
  }
  if (probe.isRoot || probe.passwordlessSudo) {
    return {
      id: 'privilege',
      status: 'warn',
      message:
        'current account has root or passwordless sudo privileges, granting Agent bash tools full machine access; use an unprivileged account in production or edge environments',
      details: { isRoot: probe.isRoot, passwordlessSudo: probe.passwordlessSudo },
    };
  }
  return {
    id: 'privilege',
    status: 'ok',
    message: 'current account does not have root or passwordless sudo privileges (least-privilege execution)',
  };
}

/** Probe `/ws/node` handshake reachability and RTT without sending `register` (so live daemons are not evicted). */
async function checkHub(hubUrl: string, nodeId: string, connectTimeoutMs: number): Promise<NodeDoctorCheck> {
  let parsed: URL;
  try {
    parsed = new URL(hubUrl);
  } catch {
    return { id: 'hub', status: 'error', message: `invalid Hub URL: ${hubUrl}` };
  }
  const wsUrl = `${parsed.protocol === 'https:' ? 'wss' : 'ws'}://${parsed.host}${parsed.pathname.replace(/\/+$/, '')}/ws/node?nodeId=${encodeURIComponent(nodeId)}`;
  return await new Promise<NodeDoctorCheck>((resolve) => {
    let settled = false;
    const started = Date.now();
    const socket = new WebSocket(wsUrl);
    const finish = (check: NodeDoctorCheck): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.terminate();
      } catch {
        // Already closed.
      }
      resolve(check);
    };
    const timer = setTimeout(
      () => finish({ id: 'hub', status: 'error', message: `Hub reachability probe timed out (${connectTimeoutMs}ms): ${hubUrl}` }),
      connectTimeoutMs,
    );
    socket.once('open', () => {
      const rttMs = Date.now() - started;
      finish({
        id: 'hub',
        status: 'ok',
        message: `Hub reachable (${hubUrl}, handshake RTT ${rttMs}ms; read-only probe without register — token not validated)`,
        details: { hubUrl, rttMs },
      });
    });
    socket.once('unexpected-response', (_req, res) => {
      try {
        res.resume();
      } catch {
        // Ignore.
      }
      finish({ id: 'hub', status: 'error', message: `Hub rejected WebSocket handshake (HTTP ${res.statusCode}): ${hubUrl}`, details: { hubUrl } });
    });
    socket.once('error', (error) => {
      finish({
        id: 'hub',
        status: 'error',
        message: `failed to connect to Hub (${error instanceof Error ? error.message : String(error)}): ${hubUrl}`,
        details: { hubUrl },
      });
    });
    socket.once('close', () => {
      if (!settled) {
        finish({ id: 'hub', status: 'error', message: `Hub connection closed before handshake completed: ${hubUrl}`, details: { hubUrl } });
      }
    });
  });
}

/** Check `<dataDir>/current.json` integrity, staged entry existence, and launcher/release version skew in release mode. */
async function checkRelease(dataDir: string, launcherVersion: string): Promise<NodeDoctorCheck> {
  const currentFile = path.join(dataDir, 'current.json');
  let current: Awaited<ReturnType<typeof readCurrentRelease>>;
  try {
    current = await readCurrentRelease(dataDir);
  } catch (error) {
    return {
      id: 'release',
      status: 'error',
      message: `active release pointer is unreadable (${error instanceof Error ? error.message : String(error)}); inspect or remove ${currentFile} to restore the bundled release`,
    };
  }
  if (current === null) {
    return {
      id: 'release',
      status: 'ok',
      message: `no staged release in current.json (running bundled version ${launcherVersion})`,
      details: { launcherVersion },
    };
  }
  let entryPath: string;
  try {
    entryPath = requireReleaseEntry(current, 'entryPath');
    await fs.access(entryPath);
  } catch (error) {
    return {
      id: 'release',
      status: 'error',
      message: `staged release ${current.version} is broken (${error instanceof Error ? error.message : String(error)}); re-upgrade or remove ${currentFile}`,
      details: { version: current.version },
    };
  }
  if (
    isStrictSemver(launcherVersion) &&
    isStrictSemver(current.version) &&
    compareStrictSemver(launcherVersion, current.version) > 0
  ) {
    return {
      id: 'release',
      status: 'warn',
      message: `global launcher (${launcherVersion}) is newer than active release in current.json (${current.version}); run "helmx-node upgrade" or remove stale ${currentFile} to use ${launcherVersion}`,
      details: { version: current.version, launcherVersion, entryPath },
    };
  }
  return {
    id: 'release',
    status: 'ok',
    message: `active release valid (version=${current.version}, entry=${entryPath})`,
    details: { version: current.version, launcherVersion, entryPath },
  };
}

/**
 * Run read-only diagnostics and return a report (`ok` is true iff no check has status `'error'`).
 * `hubUrl` precedence: explicit option -> `env.HELMX_HUB_URL` -> `identity.hubUrl`.
 */
export async function runNodeDoctor(options: NodeDoctorOptions = {}): Promise<NodeDoctorReport> {
  const env = options.env ?? process.env;
  const dataDir = resolveNodeDataDir(options.dataDir);
  const connectTimeoutMs = options.connectTimeoutMs ?? 5_000;
  const checks: NodeDoctorCheck[] = [];

  const identityCheck = await checkIdentity(dataDir);
  // Strip private identity snapshot (contains token) before adding check to report.
  const { identity: _identity, ...identityPublic } = identityCheck;
  void _identity;
  checks.push(identityPublic);
  const identity = identityCheck.identity;

  checks.push(await checkPrivilege(env, options.checkPrivilege));

  const explicitHub = options.hubUrl !== undefined && options.hubUrl !== '' ? options.hubUrl : undefined;
  const envHub = env['HELMX_HUB_URL'] !== undefined && env['HELMX_HUB_URL'] !== '' ? env['HELMX_HUB_URL'] : undefined;
  const hubUrl = explicitHub ?? envHub ?? identity?.hubUrl;
  if (identity === null || hubUrl === undefined || hubUrl === '') {
    checks.push({
      id: 'hub',
      status: 'error',
      message:
        identity === null
          ? 'identity invalid; skipping Hub reachability probe'
          : 'Hub URL not configured (pass --hub, set HELMX_HUB_URL, or bind via helmx-node service install --hub <hubUrl> --token <token>)',
    });
  } else {
    checks.push(await checkHub(hubUrl, identity.nodeId, connectTimeoutMs));
  }

  const installMode = options.installMode ?? detectNodeInstallMode();
  if (installMode === 'release') {
    checks.push(await checkRelease(dataDir, options.launcherVersion ?? getNodeVersion()));
  }

  const platform = options.platform ?? process.platform;
  if (platform === 'linux') {
    const serviceHome = options.serviceHome ?? os.homedir();
    const unitPath = path.join(serviceHome, '.config', 'systemd', 'user', 'helmx-node.service');
    const unitExists = await fs.stat(unitPath).then(() => true, () => false);
    if (unitExists) {
      const linger = await checkLinuxLinger({
        platform,
        ...(options.lingerDir !== undefined ? { lingerDir: options.lingerDir } : {}),
        ...(options.lingerUsername !== undefined ? { username: options.lingerUsername } : {}),
      });
      if (linger !== undefined) {
        checks.push(
          linger.enabled
            ? {
                id: 'service',
                status: 'ok',
                message: `systemd user lingering is enabled for ${linger.username}`,
                details: { username: linger.username, lingerEnabled: true },
              }
            : {
                id: 'service',
                status: 'warn',
                message: linger.warning!,
                details: { username: linger.username, lingerEnabled: false },
              },
        );
      }
    }
  }

  return {
    ok: !checks.some((check) => check.status === 'error'),
    dataDir,
    ...(identity !== null ? { nodeId: identity.nodeId } : {}),
    ...(hubUrl !== undefined ? { hubUrl } : {}),
    checks,
  };
}
