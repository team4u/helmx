/**
 * Maintenance commands: `upgrade` (self-upgrade), `doctor` (read-only diagnostics), `service` (OS service management).
 */
import { UsageError, logPathOf, readPidRecord, type NodeCliIo } from '../cli-context.js';
import {
  controlRequest,
  CONTROL_TIMEOUT_MS,
  CONTROL_UPGRADE_TIMEOUT_MS,
  READY_TIMEOUT_MS,
  validateUpgradeResult,
  type DaemonReadyState,
} from '../control.js';
import { flagString, readNodeIdentityStrict, stopDaemon, type CommandContext } from './shared.js';
import { detectNodeInstallMode, resolveServiceEntry, SOURCE_MODE_UPGRADE_MESSAGE } from '../service-entry.js';

export async function upgradeCommand(ctx: CommandContext): Promise<number> {
  const { io, parsed, dataDir, emit } = ctx;
  const registryUrl = flagString(parsed, 'registry');
  const targetVersion = flagString(parsed, 'version');
  const check = parsed.flags.get('check') === true;
  const force = parsed.flags.get('force') === true;
  const installMode = io.installMode ?? detectNodeInstallMode();
  // `--check` is read-only and never starts a daemon or mutates state.
  if (check) {
    const { checkNodeUpgrade } = await import('../daemon/upgrader.js');
    const result = await checkNodeUpgrade(dataDir, {
      ...(registryUrl !== undefined ? { registryUrl } : {}),
      installMode,
    });
    if (parsed.json) {
      emit({ ok: true, ...result, installMode, dataDir });
    } else {
      const lines = [
        `current:  ${result.currentVersion}`,
        `latest:   ${result.latestVersion}`,
        `update:   ${result.updateAvailable ? 'available' : 'up to date'}`,
        `mode:     ${installMode}`,
      ];
      if (installMode === 'source') {
        lines.push('note:     source/link mode disables npm self-upgrade; update source checkout and restart manually');
      }
      if (result.blocked !== undefined) {
        lines.push(`blocked:  ${result.blocked.version} since ${result.blocked.at} (${result.blocked.reason})`);
      }
      io.out(`${lines.join('\n')}\n`);
    }
    return 0;
  }
  if (installMode === 'source') {
    throw new UsageError(SOURCE_MODE_UPGRADE_MESSAGE, 'source_mode');
  }
  // Executing an upgrade requires a live managed daemon.
  const record = await readPidRecord(dataDir);
  if (record === null) {
    throw new UsageError(
      'executing an upgrade requires a running managed daemon: run helmx-node start -d first (cannot upgrade offline)',
      'not_running',
    );
  }
  const input = {
    ...(targetVersion !== undefined ? { targetVersion } : {}),
    ...(registryUrl !== undefined ? { registryUrl } : {}),
    ...(force ? { force: true } : {}),
  };
  const response = await controlRequest(
    record.endpoint,
    { type: 'upgrade', instanceId: record.instanceId, input },
    CONTROL_UPGRADE_TIMEOUT_MS,
    { pid: record.pid, instanceId: record.instanceId },
  );
  if (response === null) {
    throw new Error(
      `upgrade request failed: control channel unreachable or invalid response (endpoint ${record.endpoint}; daemon may have yielded during upgrade; check helmx-node status before retrying)`,
    );
  }
  if (response.ok !== true) {
    throw new Error(`upgrade rejected (${response.error ?? 'unknown'}); if upgrade_in_progress, wait for the current upgrade to finish`);
  }
  // Validate response schema before emitting success.
  const result = validateUpgradeResult(response.result);
  const sourcePid = record.pid;
  if (parsed.json) {
    emit({
      ok: true,
      ...result,
      previousPid: sourcePid,
      dataDir,
    });
  } else if (!result.upgraded) {
    io.out(`already at ${result.targetVersion} (no upgrade needed)\n`);
  } else {
    io.out(
      `upgraded: ${result.previousVersion} -> ${result.targetVersion}${result.pid !== undefined ? ` (new pid ${result.pid}, previous pid ${sourcePid})` : ''}\n`,
    );
  }
  return 0;
}

export async function doctorCommand(ctx: CommandContext): Promise<number> {
  const { io, parsed, dataDir, emit } = ctx;
  const { runNodeDoctor } = await import('../daemon/doctor.js');
  const report = await runNodeDoctor({
    dataDir,
    ...(flagString(parsed, 'hub') !== undefined ? { hubUrl: flagString(parsed, 'hub') } : {}),
    env: io.env,
    installMode: io.installMode ?? detectNodeInstallMode(),
    ...(io.launcherVersion !== undefined ? { launcherVersion: io.launcherVersion } : {}),
  });
  if (parsed.json) {
    emit(report);
  } else {
    const label: Record<string, string> = { ok: 'OK  ', warn: 'WARN', error: 'FAIL', info: 'INFO' };
    io.out(`helmx-node doctor (dataDir=${report.dataDir}${report.nodeId !== undefined ? `, nodeId=${report.nodeId}` : ''}${report.hubUrl !== undefined ? `, hub=${report.hubUrl}` : ''})\n`);
    for (const check of report.checks) {
      io.out(`  [${label[check.status] ?? check.status}] ${check.id}: ${check.message}\n`);
    }
    io.out(report.ok ? 'doctor result: passed (no errors)\n' : 'doctor result: errors found; fix the reported issues and retry\n');
  }
  return report.ok ? 0 : 1;
}

const DEFAULT_PROBE_TIMEOUT_MS = 10_000;

function toIdentityUsageError(error: unknown): UsageError {
  if (error instanceof UsageError) return error;
  return new UsageError(error instanceof Error ? error.message : String(error), 'invalid_identity');
}

async function defaultProbeRegistration(
  io: NodeCliIo,
  input: { hubUrl: string; token: string; nodeId: string; dataDir: string },
): Promise<{ registered: boolean; rejectReason?: string }> {
  const { createNodeDaemon } = await import('../daemon/index.js');
  const daemon = await createNodeDaemon({
    hubUrl: input.hubUrl,
    identity: { nodeId: input.nodeId, token: input.token, hubUrl: input.hubUrl },
    dataDir: input.dataDir,
    installMode: io.installMode ?? detectNodeInstallMode(),
    log: () => undefined,
  });
  try {
    const registered = await daemon.waitUntilRegistered(io.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS);
    const rejectReason = registered ? undefined : daemon.lastRejectReason();
    return { registered, ...(rejectReason !== undefined ? { rejectReason } : {}) };
  } finally {
    await daemon.close();
  }
}

const VERIFY_POLL_INTERVAL_MS = 200;

function formatUnitStateSummary(state: import('../daemon/service.js').LinuxUnitState | null): string {
  if (state === null) return 'unavailable';
  const base = `${state.activeState} (${state.subState || 'unknown'})`;
  const extras = [
    ...(state.result !== '' && state.result !== 'success' ? [`result=${state.result}`] : []),
    ...(state.execMainStatus !== undefined ? [`status=${state.execMainStatus}`] : []),
  ];
  return extras.length > 0 ? `${base}, ${extras.join(', ')}` : base;
}

async function collectServiceFailureTail(
  exec: import('../daemon/service.js').ServiceExec,
  desc: import('../daemon/service.js').ServiceSpec,
  profile: import('../daemon/service.js').OsServiceProfile,
  dataDir: string,
  readLinuxServiceLogs: typeof import('../daemon/service.js').readLinuxServiceLogs,
  readLogTailBounded: typeof import('@helmx/env-io').readLogTailBounded,
): Promise<string> {
  const sections: string[] = [];
  if (desc.platform === 'linux') {
    const unitLogs = await readLinuxServiceLogs(exec, profile.linuxUnit, 30).catch(() => '');
    if (unitLogs !== '') {
      sections.push(`--- ${profile.linuxUnit} logs (last 30 lines) ---\n${unitLogs}`);
    }
  }
  const nodeLogFile = logPathOf(dataDir);
  const nodeTail = await readLogTailBounded(nodeLogFile, 30).catch(() => '');
  if (nodeTail !== '') {
    sections.push(`--- ${nodeLogFile} last 30 lines ---\n${nodeTail}`);
  }
  return sections.length > 0 ? `\n${sections.join('\n')}` : '';
}

async function verifyNodeServiceStarted(params: {
  io: NodeCliIo;
  dataDir: string;
  exec: import('../daemon/service.js').ServiceExec;
  desc: import('../daemon/service.js').ServiceSpec;
  profile: import('../daemon/service.js').OsServiceProfile;
  previousInstanceId?: string;
}): Promise<{ pid: number; state: DaemonReadyState }> {
  const { io, dataDir, exec, desc, profile, previousInstanceId } = params;
  const { readLinuxUnitState, isLinuxUnitCrashed, readLinuxServiceLogs } = await import('../daemon/service.js');
  const { readLogTailBounded } = await import('@helmx/env-io');
  const timeoutMs = io.readyTimeoutMs ?? READY_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    if (desc.platform === 'linux') {
      const unitState = await readLinuxUnitState(exec, profile.linuxUnit);
      if (unitState !== null && isLinuxUnitCrashed(unitState)) {
        // Capture journal/unit logs before stopping the crash-looping unit so diagnostics stay intact.
        const logs = await collectServiceFailureTail(exec, desc, profile, dataDir, readLinuxServiceLogs, readLogTailBounded);
        await exec.run('systemctl', ['--user', 'stop', profile.linuxUnit]).catch(() => undefined);
        throw new Error(
          `service ${profile.linuxUnit} failed immediately after startup (${formatUnitStateSummary(unitState)}); stopped crash-looping unit (service files preserved for inspection/retry)${logs}`,
        );
      }
    }

    const record = await readPidRecord(dataDir).catch(() => null);
    if (record !== null && record.instanceId !== previousInstanceId) {
      const status = await controlRequest(
        record.endpoint,
        { type: 'status', instanceId: record.instanceId },
        CONTROL_TIMEOUT_MS,
        { pid: record.pid, instanceId: record.instanceId },
      ).catch(() => null);
      if (status !== null && status.ok === true) {
        if (desc.platform === 'linux') {
          const finalState = await readLinuxUnitState(exec, profile.linuxUnit);
          if (finalState !== null && isLinuxUnitCrashed(finalState)) {
            const logs = await collectServiceFailureTail(exec, desc, profile, dataDir, readLinuxServiceLogs, readLogTailBounded);
            await exec.run('systemctl', ['--user', 'stop', profile.linuxUnit]).catch(() => undefined);
            throw new Error(
              `service ${profile.linuxUnit} crashed right after reporting ready (${formatUnitStateSummary(finalState)}); stopped crash-looping unit (service files preserved for inspection/retry)${logs}`,
            );
          }
        }
        return {
          pid: record.pid,
          state: status.state === 'registered' ? 'registered' : 'starting',
        };
      }
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const unitState = desc.platform === 'linux' ? await readLinuxUnitState(exec, profile.linuxUnit) : null;
      const logs = await collectServiceFailureTail(exec, desc, profile, dataDir, readLinuxServiceLogs, readLogTailBounded);
      // Do not stop on timeout when systemd still shows active/running so slow startups are not killed mid-boot.
      const stateText = unitState !== null ? ` (systemd state: ${formatUnitStateSummary(unitState)})` : '';
      throw new Error(`service did not become ready within ${timeoutMs}ms${stateText}; check service status and logs${logs}`);
    }

    await new Promise((resolve) => setTimeout(resolve, Math.min(VERIFY_POLL_INTERVAL_MS, remaining)));
  }
}

export async function serviceCommand(ctx: CommandContext): Promise<number> {
  const { io, parsed, dataDir, emit } = ctx;
  const action = parsed.positional[0];
  const { installNodeService, uninstallNodeService, getNodeServiceStatus } = await import('../daemon/service.js');
  const cliEntryPath = io.serviceEntry ?? resolveServiceEntry(io.launcherEntry);
  const { hubUrl: _ignoredHub, ...serviceOpts } = io.serviceOptions ?? {};
  void _ignoredHub;

  if (action === 'install') {
    const {
      assertValidHubUrl,
      bindIdentityFromJoinToken,
      readNodeIdentity,
      updateNodeIdentityHubUrl,
      validateJoinTokenBind,
    } = await import('../daemon/index.js');

    const token = flagString(parsed, 'token');
    const rawExplicitHub = flagString(parsed, 'hub');
    const explicitHub = rawExplicitHub !== undefined && rawExplicitHub !== '' ? rawExplicitHub : undefined;
    const rawEnvHub = io.env?.['HELMX_HUB_URL'];
    const envHub = rawEnvHub !== undefined && rawEnvHub !== '' ? rawEnvHub : undefined;

    let nodeId: string;
    let finalHubUrl: string;
    let hubToPersist: string | undefined;
    let registrationState: 'registered' | 'pending' | undefined;

    if (token !== undefined) {
      const existing = await readNodeIdentity(dataDir);
      const effectiveHub = explicitHub ?? envHub ?? existing?.hubUrl ?? '';
      if (effectiveHub === '') {
        throw new UsageError('service install --token requires a Hub URL (--hub or HELMX_HUB_URL)', 'missing_hub_url');
      }
      let validated: { nodeId: string; token: string; hubUrl?: string };
      try {
        validated = await validateJoinTokenBind(dataDir, token, effectiveHub);
      } catch (error) {
        throw toIdentityUsageError(error);
      }
      finalHubUrl = validated.hubUrl ?? effectiveHub;
      nodeId = validated.nodeId;

      const probe = io.probeRegistration ?? ((input) => defaultProbeRegistration(io, input));
      const probeResult = await probe({ hubUrl: finalHubUrl, token: validated.token, nodeId, dataDir });
      if (!probeResult.registered && probeResult.rejectReason !== undefined) {
        throw new UsageError(
          `Hub rejected node registration: ${probeResult.rejectReason} (check token or re-issue with "helmx nodes issue ${nodeId}")`,
          'registration_rejected',
        );
      }
      registrationState = probeResult.registered ? 'registered' : 'pending';
    } else {
      const existing = await readNodeIdentityStrict(dataDir);
      nodeId = existing.nodeId;
      if (explicitHub !== undefined) {
        try {
          assertValidHubUrl(explicitHub);
        } catch (error) {
          throw toIdentityUsageError(error);
        }
        hubToPersist = explicitHub;
        finalHubUrl = explicitHub;
      } else if (existing.hubUrl !== undefined && existing.hubUrl !== '') {
        finalHubUrl = existing.hubUrl;
      } else if (envHub !== undefined) {
        try {
          assertValidHubUrl(envHub);
        } catch (error) {
          throw toIdentityUsageError(error);
        }
        hubToPersist = envHub;
        finalHubUrl = envHub;
      } else {
        throw new UsageError('node identity is missing a Hub URL; pass --hub <url> to bind one', 'missing_hub_url');
      }
    }

    const preInstallPid = await readPidRecord(dataDir);
    const previousInstanceId = preInstallPid?.instanceId;
    let stoppedPreviousPid: number | undefined;
    let cleanedStalePid: number | undefined;
    let startedPid: number | undefined;
    let startedState: DaemonReadyState | undefined;

    const result = await installNodeService(cliEntryPath, dataDir, {
      ...serviceOpts,
      env: serviceOpts.env ?? io.env ?? process.env,
      beforeStart: async () => {
        if (serviceOpts.beforeStart !== undefined) await serviceOpts.beforeStart();
        const existingPid = await readPidRecord(dataDir);
        if (existingPid !== null) {
          const stopped = await stopDaemon(io, dataDir);
          if (stopped.outcome === 'stopped') stoppedPreviousPid = stopped.pid;
          else if (stopped.outcome === 'stale') cleanedStalePid = stopped.pid;
        }
        try {
          if (token !== undefined) {
            await bindIdentityFromJoinToken(dataDir, token, finalHubUrl);
          } else if (hubToPersist !== undefined) {
            await updateNodeIdentityHubUrl(dataDir, hubToPersist);
          }
        } catch (error) {
          throw toIdentityUsageError(error);
        }
      },
      afterStart: async (afterCtx) => {
        if (serviceOpts.afterStart !== undefined) {
          await serviceOpts.afterStart(afterCtx);
        }
        if (io.verifyServiceStarted !== undefined) {
          const verified = await io.verifyServiceStarted({
            ...afterCtx,
            ...(previousInstanceId !== undefined ? { previousInstanceId } : {}),
          });
          if (verified?.pid !== undefined) startedPid = verified.pid;
          if (verified?.state !== undefined) startedState = verified.state;
          return;
        }
        const verified = await verifyNodeServiceStarted({
          io,
          dataDir,
          exec: afterCtx.exec,
          desc: afterCtx.desc,
          profile: afterCtx.profile,
          ...(previousInstanceId !== undefined ? { previousInstanceId } : {}),
        });
        startedPid = verified.pid;
        startedState = verified.state;
      },
    });

    if (parsed.json) {
      emit({
        ...result,
        nodeId,
        hubUrl: finalHubUrl,
        ...(registrationState !== undefined ? { registration: registrationState } : {}),
        ...(stoppedPreviousPid !== undefined ? { stoppedPreviousPid } : {}),
        ...(cleanedStalePid !== undefined ? { cleanedStalePid } : {}),
        ...(startedPid !== undefined ? { pid: startedPid } : {}),
        ...(startedState !== undefined ? { state: startedState } : {}),
      });
    } else {
      const lingerLine =
        result.lingerEnabled !== undefined
          ? [
              `linger:   ${
                result.lingerEnabled
                  ? result.lingerAutoEnabled
                    ? 'enabled (auto-enabled)'
                    : 'enabled'
                  : 'disabled (service will stop on SSH logout)'
              }`,
            ]
          : [];
      const lines = [
        ...(stoppedPreviousPid !== undefined ? [`stopped previous daemon (pid ${stoppedPreviousPid})`] : []),
        ...(cleanedStalePid !== undefined ? [`removed stale pid file (pid ${cleanedStalePid})`] : []),
        result.message,
        `nodeId:   ${nodeId}`,
        `hub:      ${finalHubUrl}`,
        ...(startedPid !== undefined ? [`pid:      ${startedPid}${startedState !== undefined ? ` (${startedState})` : ''}`] : []),
        ...(registrationState === 'registered'
          ? ['register: registered']
          : registrationState === 'pending'
            ? ['register: pending (Hub unreachable during preflight; service will keep reconnecting with backoff)']
            : []),
        `config:   ${result.configPath}`,
        ...(result.targetPath !== undefined ? [`active:   ${result.targetPath}`] : []),
        ...(result.nodePath !== undefined ? [`node:     ${result.nodePath}`] : []),
        ...(result.platform !== 'win32' ? [`path:     ${result.envPath ?? '(not set)'}`] : []),
        ...lingerLine,
        ...(result.startWarning !== undefined ? [`warn:     ${result.startWarning}`] : []),
        ...(result.lingerWarning !== undefined ? ['', `WARNING: ${result.lingerWarning}`] : []),
      ];
      io.out(`${lines.join('\n')}\n`);
    }
    return result.ok ? 0 : 1;
  }

  if (action === 'uninstall') {
    const result = await uninstallNodeService(cliEntryPath, dataDir, serviceOpts);
    let stoppedPreviousPid: number | undefined;
    let cleanedStalePid: number | undefined;
    if (result.ok) {
      const leftover = await readPidRecord(dataDir);
      if (leftover !== null) {
        const stopped = await stopDaemon(io, dataDir);
        if (stopped.outcome === 'stopped') stoppedPreviousPid = stopped.pid;
        else if (stopped.outcome === 'stale') cleanedStalePid = stopped.pid;
      }
    }
    if (parsed.json) {
      emit({
        ...result,
        ...(stoppedPreviousPid !== undefined ? { stoppedPreviousPid } : {}),
        ...(cleanedStalePid !== undefined ? { cleanedStalePid } : {}),
      });
    } else {
      const lines = [
        ...(stoppedPreviousPid !== undefined ? [`stopped daemon (pid ${stoppedPreviousPid})`] : []),
        ...(cleanedStalePid !== undefined ? [`removed stale pid file (pid ${cleanedStalePid})`] : []),
        result.message,
      ];
      io.out(`${lines.join('\n')}\n`);
    }
    return result.ok ? 0 : 1;
  }

  const status = await getNodeServiceStatus(cliEntryPath, dataDir, serviceOpts);
  if (parsed.json) {
    emit(status);
  } else {
    const lines = [
      `platform:  ${status.platform}`,
      `installed: ${status.installed === null ? 'unknown (query failed)' : status.installed ? 'yes' : 'no'}`,
      `running:   ${status.running}`,
      ...(status.platform !== 'win32' && (status.envPath !== undefined || status.installed === true)
        ? [`path:      ${status.envPath ?? '(not set)'}`]
        : []),
      `config:    ${status.configPath}`,
      ...(status.lingerWarning !== undefined ? [`warn:      ${status.lingerWarning}`] : []),
      ...(status.detail !== undefined && status.detail !== '' ? [`detail:    ${status.detail}`] : []),
    ];
    io.out(`${lines.join('\n')}\n`);
  }
  return 0;
}
