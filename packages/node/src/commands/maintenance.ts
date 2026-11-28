/**
 * Maintenance commands: `upgrade` (self-upgrade), `doctor` (read-only diagnostics), `service` (OS service management).
 */
import { UsageError, readPidRecord, type NodeCliIo } from '../cli-context.js';
import { controlRequest, CONTROL_UPGRADE_TIMEOUT_MS, validateUpgradeResult } from '../control.js';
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

export async function serviceCommand(ctx: CommandContext): Promise<number> {
  const { io, parsed, dataDir, emit } = ctx;
  const action = parsed.positional[0];
  const { installNodeService, uninstallNodeService, getNodeServiceStatus } = await import('../daemon/service.js');
  const cliEntryPath = io.serviceEntry ?? resolveServiceEntry();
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

    let stoppedPreviousPid: number | undefined;
    const result = await installNodeService(cliEntryPath, dataDir, {
      ...serviceOpts,
      env: serviceOpts.env ?? io.env ?? process.env,
      beforeStart: async () => {
        if (serviceOpts.beforeStart !== undefined) await serviceOpts.beforeStart();
        const existingPid = await readPidRecord(dataDir);
        if (existingPid !== null) {
          const stopped = await stopDaemon(io, dataDir);
          if (stopped.outcome === 'stopped') stoppedPreviousPid = stopped.pid;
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
    });

    if (parsed.json) {
      emit({
        ...result,
        nodeId,
        hubUrl: finalHubUrl,
        ...(registrationState !== undefined ? { registration: registrationState } : {}),
        ...(stoppedPreviousPid !== undefined ? { stoppedPreviousPid } : {}),
      });
    } else {
      const lines = [
        ...(stoppedPreviousPid !== undefined ? [`stopped previous daemon (pid ${stoppedPreviousPid})`] : []),
        result.message,
        `nodeId:   ${nodeId}`,
        `hub:      ${finalHubUrl}`,
        ...(registrationState === 'registered'
          ? ['register: registered']
          : registrationState === 'pending'
            ? ['register: pending (Hub unreachable during preflight; service will keep reconnecting with backoff)']
            : []),
        `config:   ${result.configPath}`,
        ...(result.targetPath !== undefined ? [`active:   ${result.targetPath}`] : []),
        ...(result.nodePath !== undefined ? [`node:     ${result.nodePath}`] : []),
        ...(result.platform !== 'win32' ? [`path:     ${result.envPath ?? '(not set)'}`] : []),
        ...(result.startWarning !== undefined ? [`warn:     ${result.startWarning}`] : []),
        ...(result.lingerWarning !== undefined ? [`warn:     ${result.lingerWarning}`] : []),
      ];
      io.out(`${lines.join('\n')}\n`);
    }
    return result.ok ? 0 : 1;
  }

  if (action === 'uninstall') {
    const result = await uninstallNodeService(cliEntryPath, dataDir, serviceOpts);
    let stoppedPreviousPid: number | undefined;
    if (result.ok) {
      const leftover = await readPidRecord(dataDir);
      if (leftover !== null) {
        const stopped = await stopDaemon(io, dataDir);
        if (stopped.outcome === 'stopped') stoppedPreviousPid = stopped.pid;
      }
    }
    if (parsed.json) {
      emit({ ...result, ...(stoppedPreviousPid !== undefined ? { stoppedPreviousPid } : {}) });
    } else {
      const lines = [
        ...(stoppedPreviousPid !== undefined ? [`stopped daemon (pid ${stoppedPreviousPid})`] : []),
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
