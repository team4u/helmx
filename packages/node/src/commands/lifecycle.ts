/**
 * Lifecycle commands: `connect`, `start`, `stop`, `restart`, and `status`.
 */
import { compareStrictSemver, isStrictSemver, nodeProtocolDiagnostic, omitUndefined, pickDefinedFields } from '@helmx/protocol';
import { readPidRecord, UsageError } from '../cli-context.js';
import { controlRequest, readCurrentRelease } from '@helmx/env-io';
import { bindIdentityFromJoinToken, prepareNodeIdentity, readNodeIdentity } from '../daemon/identity.js';
import { runDaemonProcess } from '../daemon-process.js';
import { runForegroundLauncher, startDaemon } from '../launcher.js';
import { detectNodeInstallMode } from '../service-entry.js';
import { flagString, readNodeIdentityStrict, resolveHubUrl, statusDaemon, stopDaemon, type CommandContext } from './shared.js';

export async function prepareCommand({ io, parsed, dataDir, emit }: CommandContext): Promise<number> {
  const hubUrl = await resolveHubUrl(io, parsed, true);
  emit(await prepareNodeIdentity(dataDir, parsed.positional[0]!, hubUrl));
  return 0;
}

export async function connectCommand({ io, parsed, dataDir, emit }: CommandContext): Promise<number> {
  const { runNodeDaemonHandle } = await import('../daemon/index.js');
  const hubUrl = parsed.positional[0] && /^https?:\/\//.test(parsed.positional[0]) ? parsed.positional[0] : await resolveHubUrl(io, parsed, true);
  const token = flagString(parsed, 'token');
  if (token === undefined) throw new UsageError('connect requires --token <token> (JOIN token nodeId:secret)', 'missing_token');
  await bindIdentityFromJoinToken(dataDir, token, hubUrl);
  const identity = await readNodeIdentity(dataDir);
  if (identity === null) throw new Error('failed to read identity after writing it (internal error)');
  if (parsed.flags.get('once') === true) {
    const handle = await runNodeDaemonHandle({ hubUrl, token }, { dataDir, ...(io.installMode !== undefined ? { installMode: io.installMode } : {}) });
    const ok = await handle.waitUntilRegistered(15_000);
    const protocol = handle.currentProtocol();
    const reason = ok ? undefined : handle.lastRejectReason();
    await handle.close();
    if (parsed.json) emit(omitUndefined({ ok, nodeId: identity.nodeId, hubUrl, dataDir, registered: ok, reason, protocol, protocolDiagnostic: protocol && nodeProtocolDiagnostic(protocol) }));
    else if (ok) io.out(`connected and registered: node ${identity.nodeId} -> ${hubUrl}\n`);
    else io.err(`registration failed for node ${identity.nodeId} (${hubUrl})${reason !== undefined ? `: ${reason}` : ': timed out or Hub unreachable'}\n`);
    return ok ? 0 : 1;
  }
  return runDaemonProcess({ io, json: parsed.json, dataDir, hubUrl, token, nodeId: identity.nodeId });
}

async function launchDetached(
  { io, parsed, dataDir, emit }: CommandContext,
  mode: 'start' | 'restart',
  nodeId: string,
  hubUrl: string,
  previousPid?: number,
): Promise<number> {
  const { pid, logPath, readyState: state } = await startDaemon(io, dataDir, hubUrl);
  const restart = mode === 'restart';
  const message = state === 'registered'
    ? `daemon started and registered with Hub (pid ${pid})`
    : `daemon started (pid ${pid}), registration not yet complete: will keep reconnecting with backoff if Hub is unreachable; check logs at ${logPath}`;
  if (parsed.json) {
    emit(omitUndefined({ ok: true, pid, dataDir, hubUrl, nodeId, logPath, state, message: restart ? undefined : message, previousPid }));
    return 0;
  }
  const lines: string[] = [];
  if (previousPid !== undefined) lines.push(`stopped previous daemon (pid ${previousPid})`);
  else if (restart) lines.push('no previous daemon was running');
  if (restart) lines.push(`started daemon (pid ${pid}, node ${nodeId}, state ${state})`);
  else lines.push(message, `node:     ${nodeId}`);
  lines.push(`hub:      ${hubUrl}`);
  if (!restart) lines.push(`state:    ${state}`);
  lines.push(`log:      ${logPath}`);
  io.out(lines.join('\n') + '\n');
  return 0;
}

export async function startCommand(ctx: CommandContext): Promise<number> {
  const { io, parsed, dataDir } = ctx;
  const hubUrl = await resolveHubUrl(io, parsed, false);
  const token = flagString(parsed, 'token');

  if (parsed.flags.get('daemon') === true || parsed.flags.get('d') === true) {
    let previousPid: number | undefined;
    if (token !== undefined) {
      await bindIdentityFromJoinToken(dataDir, token, hubUrl);
      const existing = await readPidRecord(dataDir);
      if (existing !== null && (await controlRequest(existing.endpoint, { type: 'status', instanceId: existing.instanceId }))?.ok === true) {
        await stopDaemon(io, dataDir);
        previousPid = existing.pid;
      }
    }
    const identity = await readNodeIdentityStrict(dataDir);
    const effectiveHub = hubUrl || identity.hubUrl || '';
    if (!effectiveHub) throw new UsageError('detached start requires a Hub URL (--hub or bound hubUrl)', 'missing_hub_url');
    return launchDetached(ctx, 'start', identity.nodeId, effectiveHub, previousPid);
  }

  const instanceId = io.env?.['HELMX_NODE_INSTANCE_ID'];
  const endpoint = io.env?.['HELMX_NODE_CONTROL_ENDPOINT'];
  if (instanceId && endpoint) {
    const identity = await readNodeIdentity(dataDir);
    const effectiveToken = token ?? identity?.token;
    const effectiveHub = hubUrl || identity?.hubUrl || '';
    if (effectiveToken === undefined || !effectiveHub) {
      throw new UsageError('controlled start requires a bound identity or --token + --hub; or use start -d to run in background', 'missing_identity');
    }
    return runDaemonProcess({ io, json: parsed.json, dataDir, hubUrl: effectiveHub, token: effectiveToken, nodeId: identity?.nodeId ?? '?', control: { instanceId, endpoint } });
  }

  if (token !== undefined && hubUrl !== '') await bindIdentityFromJoinToken(dataDir, token, hubUrl);
  const launcherIdentity = await readNodeIdentityStrict(dataDir);
  const launcherHub = hubUrl || launcherIdentity.hubUrl || '';
  if (!launcherHub) throw new UsageError('launcher start requires a Hub URL (--hub or bound hubUrl)', 'missing_hub_url');
  return runForegroundLauncher(io, dataDir, launcherHub, parsed.json);
}

export async function stopCommand({ io, parsed, dataDir, emit }: CommandContext): Promise<number> {
  const stopped = await stopDaemon(io, dataDir);
  if (parsed.json) emit({ ok: true, stopped: true, outcome: stopped.outcome, pid: stopped.pid, dataDir });
  else io.out(stopped.outcome === 'stale' ? `daemon was not running (removed stale pid ${stopped.pid})\n` : `daemon pid ${stopped.pid} stopped\n`);
  return 0;
}

export async function restartCommand(ctx: CommandContext): Promise<number> {
  const { io, parsed, dataDir } = ctx;
  const hubUrl = await resolveHubUrl(io, parsed, false);
  const token = flagString(parsed, 'token');
  if (token !== undefined) {
    const existing = await readNodeIdentity(dataDir);
    await bindIdentityFromJoinToken(dataDir, token, hubUrl || existing?.hubUrl || '');
  }
  const identity = await readNodeIdentityStrict(dataDir);
  const effectiveHub = hubUrl || identity.hubUrl || '';
  if (!effectiveHub) throw new UsageError('restart requires a bound Hub URL (run helmx-node start -d --hub <url> --token <token> first)', 'missing_identity');
  const previous = await readPidRecord(dataDir);
  if (previous !== null) await stopDaemon(io, dataDir);
  return launchDetached(ctx, 'restart', identity.nodeId, effectiveHub, previous?.pid);
}

export async function statusCommand({ io, parsed, dataDir, emit }: CommandContext): Promise<number> {
  const { getNodeVersion } = await import('../daemon/upgrader.js');
  const identity = await readNodeIdentity(dataDir);
  const daemon = await statusDaemon(io, dataDir);
  const installMode = daemon.installMode ?? io.installMode ?? detectNodeInstallMode();
  const currentRelease = installMode === 'release' ? await readCurrentRelease(dataDir) : null;
  const selfVersion = getNodeVersion();
  const launcherVersion = io.launcherVersion ?? selfVersion;
  const version = daemon.version ?? currentRelease?.version ?? selfVersion;

  let launcherWarning: string | undefined;
  if (installMode === 'release' && currentRelease !== null) {
    if (isStrictSemver(launcherVersion) && isStrictSemver(currentRelease.version) && compareStrictSemver(launcherVersion, currentRelease.version) > 0) {
      launcherWarning = `global launcher (${launcherVersion}) is newer than active release in current.json (${currentRelease.version}); run "helmx-node upgrade" or remove stale current.json to use ${launcherVersion}`;
    } else if (io.launcherVersion === undefined && selfVersion !== currentRelease.version) {
      launcherWarning = `running old launcher (${selfVersion}) directly without delegating to active release (${currentRelease.version}); reinstall @helmx/node globally to upgrade the launcher`;
    }
  }

  if (parsed.json) {
    emit({
      bound: identity !== null,
      ...(identity !== null ? { nodeId: identity.nodeId, hubUrl: identity.hubUrl ?? null } : {}),
      dataDir, version, installMode, launcherVersion,
      ...omitUndefined({ launcherWarning, pidStale: daemon.pidStale || undefined }),
      ...pickDefinedFields(daemon, 'pid', 'pidAlive', 'state', 'detail'),
    });
    return 0;
  }
  const processLine = daemon.pid === null
    ? 'not running'
    : daemon.pidAlive
      ? `running (pid ${daemon.pid}, state ${daemon.state ?? 'unknown'})`
      : `not running (stale pid ${daemon.pid})`;
  io.out([
    `identity: ${identity !== null ? `bound (nodeId=${identity.nodeId})` : 'not bound'}`,
    ...(identity?.hubUrl ? [`hub:      ${identity.hubUrl}`] : []),
    `daemon:   ${processLine}`,
    `version:  ${version}`,
    ...(launcherVersion !== version ? [`launcher: ${launcherVersion}`] : []),
    `mode:     ${installMode}`,
    `dataDir:  ${dataDir}`,
    ...(daemon.detail !== undefined ? [`detail:   ${daemon.detail}`] : []),
    ...(launcherWarning !== undefined ? [`warn:     ${launcherWarning}`] : []),
  ].join('\n') + '\n');
  return 0;
}
