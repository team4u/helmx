/**
 * Read-only node diagnostics (`helmx-node doctor`; zero disk writes, zero side effects).
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { WebSocket } from 'ws';
import { compareStrictSemver, isStrictSemver, type NodeInstallMode } from '@helmx/protocol';
import { checkLinuxLinger, execBounded, readCurrentRelease, requireReleaseEntry } from '@helmx/env-io';
import { detectNodeInstallMode } from '../service-entry.js';
import { readNodeIdentity, resolveNodeDataDir } from './identity.js';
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
  installMode?: NodeInstallMode;
  launcherVersion?: string;
  checkPrivilege?: () => Promise<{ isRoot: boolean; passwordlessSudo: boolean }>;
  connectTimeoutMs?: number;
  platform?: NodeJS.Platform;
  serviceHome?: string;
  lingerDir?: string;
  lingerUsername?: string;
}

const SUDO_PROBE_TIMEOUT_MS = 1_500;
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

async function probePasswordlessSudo(env: NodeJS.ProcessEnv): Promise<boolean> {
  const res = await execBounded('sudo', ['-n', 'true'], {
    env: { ...process.env, ...env },
    timeoutMs: SUDO_PROBE_TIMEOUT_MS,
    maxBytes: 0,
  });
  return res.code === 0 && !res.timedOut;
}

async function checkIdentity(dataDir: string): Promise<NodeDoctorCheck & { identity: Awaited<ReturnType<typeof readNodeIdentity>> }> {
  const file = path.join(dataDir, 'node.json');
  let identity: Awaited<ReturnType<typeof readNodeIdentity>> = null;
  try {
    identity = await readNodeIdentity(dataDir);
  } catch (error) {
    return {
      id: 'identity', status: 'error', identity,
      message: `node identity file is unreadable (${errMsg(error)}); inspect and remove ${file}, then re-bind with helmx-node service install --hub <hubUrl> --token <token> (or helmx-node start -d --hub <hubUrl> --token <token>)`,
    };
  }
  if (identity === null) {
    return {
      id: 'identity', status: 'error', identity,
      message: `node identity file not found at ${file}; bind a JOIN token first with helmx-node service install --hub <hubUrl> --token <token> (or helmx-node start -d --hub <hubUrl> --token <token>)`,
    };
  }
  if (process.platform !== 'win32') {
    let mode: number;
    try { mode = (await fs.stat(file)).mode & 0o777; } catch (error) {
      return { id: 'identity', status: 'error', identity, message: `failed to read identity file permissions (${file}): ${errMsg(error)}` };
    }
    const modeOctal = mode.toString(8).padStart(3, '0');
    if (mode !== 0o600) {
      return {
        id: 'identity', status: 'error', identity, details: { nodeId: identity.nodeId, mode: modeOctal },
        message: `node identity file permissions are ${modeOctal}, expected 0600 (contains secret token); fix with chmod 600 ${file}`,
      };
    }
    return { id: 'identity', status: 'ok', identity, details: { nodeId: identity.nodeId, mode: '0600' }, message: `node identity valid (nodeId=${identity.nodeId}, mode 0600)` };
  }
  return { id: 'identity', status: 'ok', identity, details: { nodeId: identity.nodeId }, message: `node identity valid (nodeId=${identity.nodeId})` };
}

async function checkPrivilege(
  env: NodeJS.ProcessEnv,
  injected?: () => Promise<{ isRoot: boolean; passwordlessSudo: boolean }>,
): Promise<NodeDoctorCheck> {
  const probe = injected !== undefined
    ? await injected()
    : (() => {
        const isRoot = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() === 0;
        return Promise.resolve(!isRoot && process.platform !== 'win32' ? probePasswordlessSudo(env) : false).then((passwordlessSudo) => ({ isRoot, passwordlessSudo }));
      })();
  const resolved = await probe;
  if (resolved.isRoot || resolved.passwordlessSudo) {
    return {
      id: 'privilege', status: 'warn', details: { isRoot: resolved.isRoot, passwordlessSudo: resolved.passwordlessSudo },
      message: 'current account has root or passwordless sudo privileges, granting Agent bash tools full machine access; use an unprivileged account in production or edge environments',
    };
  }
  return { id: 'privilege', status: 'ok', message: 'current account does not have root or passwordless sudo privileges (least-privilege execution)' };
}

async function checkHub(hubUrl: string, nodeId: string, connectTimeoutMs: number): Promise<NodeDoctorCheck> {
  let parsed: URL;
  try { parsed = new URL(hubUrl); } catch { return { id: 'hub', status: 'error', message: `invalid Hub URL: ${hubUrl}` }; }
  const wsUrl = `${parsed.protocol === 'https:' ? 'wss' : 'ws'}://${parsed.host}${parsed.pathname.replace(/\/+$/, '')}/ws/node?nodeId=${encodeURIComponent(nodeId)}`;
  return new Promise<NodeDoctorCheck>((resolve) => {
    let settled = false;
    const started = Date.now();
    const socket = new WebSocket(wsUrl);
    const finish = (check: NodeDoctorCheck): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.terminate(); } catch { /* already closed */ }
      resolve(check);
    };
    const timer = setTimeout(() => finish({ id: 'hub', status: 'error', message: `Hub reachability probe timed out (${connectTimeoutMs}ms): ${hubUrl}` }), connectTimeoutMs);
    socket.once('open', () => {
      const rttMs = Date.now() - started;
      finish({ id: 'hub', status: 'ok', details: { hubUrl, rttMs }, message: `Hub reachable (${hubUrl}, handshake RTT ${rttMs}ms; read-only probe without register — token not validated)` });
    });
    socket.once('unexpected-response', (_req, res) => {
      try { res.resume(); } catch { /* ignore */ }
      finish({ id: 'hub', status: 'error', details: { hubUrl }, message: `Hub rejected WebSocket handshake (HTTP ${res.statusCode}): ${hubUrl}` });
    });
    socket.once('error', (error) => finish({ id: 'hub', status: 'error', details: { hubUrl }, message: `failed to connect to Hub (${errMsg(error)}): ${hubUrl}` }));
    socket.once('close', () => finish({ id: 'hub', status: 'error', details: { hubUrl }, message: `Hub connection closed before handshake completed: ${hubUrl}` }));
  });
}

async function checkRelease(dataDir: string, launcherVersion: string): Promise<NodeDoctorCheck> {
  const currentFile = path.join(dataDir, 'current.json');
  let current: Awaited<ReturnType<typeof readCurrentRelease>>;
  try { current = await readCurrentRelease(dataDir); } catch (error) {
    return { id: 'release', status: 'error', message: `active release pointer is unreadable (${errMsg(error)}); inspect or remove ${currentFile} to restore the bundled release` };
  }
  if (current === null) {
    return { id: 'release', status: 'ok', details: { launcherVersion }, message: `no staged release in current.json (running bundled version ${launcherVersion})` };
  }
  let entryPath: string;
  try { entryPath = requireReleaseEntry(current, 'entryPath'); await fs.access(entryPath); } catch (error) {
    return { id: 'release', status: 'error', details: { version: current.version }, message: `staged release ${current.version} is broken (${errMsg(error)}); re-upgrade or remove ${currentFile}` };
  }
  if (isStrictSemver(launcherVersion) && isStrictSemver(current.version) && compareStrictSemver(launcherVersion, current.version) > 0) {
    return {
      id: 'release', status: 'warn', details: { version: current.version, launcherVersion, entryPath },
      message: `global launcher (${launcherVersion}) is newer than active release in current.json (${current.version}); run "helmx-node upgrade" or remove stale ${currentFile} to use ${launcherVersion}`,
    };
  }
  return { id: 'release', status: 'ok', details: { version: current.version, launcherVersion, entryPath }, message: `active release valid (version=${current.version}, entry=${entryPath})` };
}

export async function runNodeDoctor(options: NodeDoctorOptions = {}): Promise<NodeDoctorReport> {
  const env = options.env ?? process.env;
  const dataDir = resolveNodeDataDir(options.dataDir);
  const checks: NodeDoctorCheck[] = [];

  const { identity, ...identityPublic } = await checkIdentity(dataDir);
  checks.push(identityPublic);
  checks.push(await checkPrivilege(env, options.checkPrivilege));

  const hubUrl = (options.hubUrl || undefined) ?? (env['HELMX_HUB_URL'] || undefined) ?? identity?.hubUrl;
  if (identity === null || !hubUrl) {
    checks.push({
      id: 'hub', status: 'error',
      message: identity === null
        ? 'identity invalid; skipping Hub reachability probe'
        : 'Hub URL not configured (pass --hub, set HELMX_HUB_URL, or bind via helmx-node service install --hub <hubUrl> --token <token>)',
    });
  } else {
    checks.push(await checkHub(hubUrl, identity.nodeId, options.connectTimeoutMs ?? 5_000));
  }

  if ((options.installMode ?? detectNodeInstallMode()) === 'release') {
    checks.push(await checkRelease(dataDir, options.launcherVersion ?? getNodeVersion()));
  }

  const platform = options.platform ?? process.platform;
  if (platform === 'linux') {
    const unitPath = path.join(options.serviceHome ?? os.homedir(), '.config', 'systemd', 'user', 'helmx-node.service');
    if (await fs.stat(unitPath).then(() => true, () => false)) {
      const linger = await checkLinuxLinger({
        platform,
        ...(options.lingerDir !== undefined ? { lingerDir: options.lingerDir } : {}),
        ...(options.lingerUsername !== undefined ? { username: options.lingerUsername } : {}),
      });
      if (linger !== undefined) {
        checks.push({
          id: 'service',
          status: linger.enabled ? 'ok' : 'warn',
          message: linger.enabled ? `systemd user lingering is enabled for ${linger.username}` : linger.warning!,
          details: { username: linger.username, lingerEnabled: linger.enabled },
        });
      }
    }
  }

  return {
    ok: !checks.some((c) => c.status === 'error'),
    dataDir,
    ...(identity !== null ? { nodeId: identity.nodeId } : {}),
    ...(hubUrl !== undefined ? { hubUrl } : {}),
    checks,
  };
}
