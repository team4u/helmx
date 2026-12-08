/**
 * Daemon upgrade RPC input validation and state machine:
 * - Boundary validation for `nodeCheckUpgrade`, `nodeUpgrade`, and `confirmUpgrade`.
 * - Serializes upgrade execution, draining transitions, reconnect suspension, and candidate activation.
 */

import process from 'node:process';
import {
  compileValidator,
  s,
  type NodeInstallMode,
  type NodeUpgradeCheckInput,
  type NodeUpgradeCheckResult,
  type NodeUpgradeCommit,
  type NodeUpgradeResult,
  type NodeUpgradeRpcInput,
  type RpcEnvError,
  type RpcResult,
} from '@helmx/protocol';
import { SOURCE_MODE_UPGRADE_MESSAGE } from '../service-entry.js';
import {
  UpgradeCommitUnconfirmedError,
  UpgradeCooldownError,
  UpgradeRejectedError,
  checkNodeUpgrade,
  filterRpcRegistryUrl,
  getNodeVersion,
  performNodeUpgrade,
  type PerformNodeUpgradeOptions,
} from './upgrader.js';

function invalidError(message: string): Error {
  return Object.assign(new Error(message), { code: 'invalid' });
}

const ATTEMPT_ID_SCHEMA = s.string({ minLength: 1, maxLength: 128 });
const UPGRADE_CHECK_VALIDATOR = compileValidator<NodeUpgradeCheckInput>(
  s.object({ registryUrl: s.optional(s.string()) }),
);
const UPGRADE_RPC_VALIDATOR = compileValidator<NodeUpgradeRpcInput>(
  s.object({
    targetVersion: s.optional(s.string()),
    registryUrl: s.optional(s.string()),
    force: s.optional(s.boolean()),
    attemptId: s.optional(ATTEMPT_ID_SCHEMA),
  }),
);
const UPGRADE_COMMIT_VALIDATOR = compileValidator<NodeUpgradeCommit>(
  s.object({
    attemptId: ATTEMPT_ID_SCHEMA,
    version: s.string({ minLength: 1, maxLength: 128 }),
    previousVersion: s.string({ minLength: 1, maxLength: 128 }),
    pid: s.integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  }),
);

function parseUpgradeOrThrow<T>(
  validator: ReturnType<typeof compileValidator<T>>,
  input: unknown,
  label: string,
): T {
  if (!validator.check(input)) {
    const first = validator.errors(input)[0];
    const where = first?.instancePath ? `${label}${first.instancePath}` : label;
    throw invalidError(`${where}: ${first?.message ?? 'invalid value'}`);
  }
  return input;
}

export function assertUpgradeCheckInput(input: unknown): NodeUpgradeCheckInput | undefined {
  if (input === undefined || input === null) return undefined;
  return parseUpgradeOrThrow(UPGRADE_CHECK_VALIDATOR, input, 'upgradeCheck');
}

export function assertUpgradeRpcInput(input: unknown): NodeUpgradeRpcInput | undefined {
  if (input === undefined || input === null) return undefined;
  return parseUpgradeOrThrow(UPGRADE_RPC_VALIDATOR, input, 'upgrade');
}

export function assertUpgradeCommit(input: unknown): NodeUpgradeCommit {
  return parseUpgradeOrThrow(UPGRADE_COMMIT_VALIDATOR, input, 'upgradeCommit');
}

function rpcErrorOf(error: unknown): RpcEnvError {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof UpgradeCooldownError) {
    return {
      code: 'cooldown',
      message,
      ...(Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0
        ? { retryAfterMs: Math.ceil(error.retryAfterMs) }
        : {}),
    };
  }
  if (error instanceof UpgradeRejectedError) return { code: 'invalid', message };
  const rawRecord = error as { code?: unknown; retryAfterMs?: unknown } | null | undefined;
  const code = rawRecord?.code;
  if (code === 'invalid' || code === 'not_supported' || code === 'source_mode' || code === 'cooldown' || code === 'aborted') {
    const rawRetryAfterMs = rawRecord?.retryAfterMs;
    const retryAfterMs =
      code === 'cooldown' && typeof rawRetryAfterMs === 'number' && Number.isFinite(rawRetryAfterMs) && rawRetryAfterMs > 0
        ? Math.ceil(rawRetryAfterMs)
        : undefined;
    return {
      code,
      message,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }
  return { code: 'unknown', message };
}

function isCommitUnconfirmed(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current !== undefined && current !== null; depth += 1) {
    if (current instanceof UpgradeCommitUnconfirmedError) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function resolveUpgradeRegistry(registryUrl: string | undefined, trustedRegistry: boolean): string | undefined {
  return trustedRegistry === true
    ? (registryUrl === undefined || registryUrl === '' ? undefined : registryUrl)
    : filterRpcRegistryUrl(registryUrl);
}

async function unwrapRpc<T>(result: Promise<RpcResult<T>>): Promise<T> {
  const settled = await result;
  if (!settled.ok) {
    throw Object.assign(new Error(settled.error.message), {
      code: settled.error.code,
      ...(settled.error.retryAfterMs !== undefined ? { retryAfterMs: settled.error.retryAfterMs } : {}),
    });
  }
  return settled.value;
}

export interface DaemonUpgradeControllerDeps {
  dataDir: string;
  installMode: NodeInstallMode;
  prepareUpgradeReplacement?: PerformNodeUpgradeOptions['prepareReplacement'];
  onUpgradeReplaced?: (pid: number) => void;
  upgradeAttemptId?: string;
  pendingActivation?: boolean;
  isClosed(): boolean;
  getActiveWorkloadCount(): number;
  applyDraining(draining: boolean): void;
  onResumeReconnect(): void;
  onCommitConfirmed(): void;
}

export interface DaemonUpgradeController {
  checkUpgradeRpc(input: NodeUpgradeCheckInput | undefined, trustedRegistry: boolean): Promise<RpcResult<NodeUpgradeCheckResult>>;
  upgradeRpc(input: NodeUpgradeRpcInput | undefined, trustedRegistry: boolean): Promise<RpcResult<NodeUpgradeResult>>;
  checkUpgrade(input?: NodeUpgradeCheckInput, trustedRegistry?: boolean): Promise<NodeUpgradeCheckResult>;
  upgrade(input?: NodeUpgradeRpcInput, trustedRegistry?: boolean): Promise<NodeUpgradeResult>;
  confirmUpgrade(commit: NodeUpgradeCommit): Promise<void>;
  isUpgrading(): boolean;
  isReconnectSuspended(): boolean;
  getUpgradeCommit(): NodeUpgradeCommit | undefined;
}

export function createDaemonUpgradeController(deps: DaemonUpgradeControllerDeps): DaemonUpgradeController {
  let upgradeInFlight: Promise<RpcResult<NodeUpgradeResult>> | undefined;
  let upgradeActive = false;
  let upgradeCommit: NodeUpgradeCommit | undefined;
  let suspendReconnect = false;

  const checkUpgradeRpc = async (
    input: NodeUpgradeCheckInput | undefined,
    trustedRegistry: boolean,
  ): Promise<RpcResult<NodeUpgradeCheckResult>> => {
    try {
      const parsed = assertUpgradeCheckInput(input);
      const registryUrl = resolveUpgradeRegistry(parsed?.registryUrl, trustedRegistry);
      const value = await checkNodeUpgrade(deps.dataDir, {
        ...(registryUrl !== undefined ? { registryUrl } : {}),
        currentVersion: getNodeVersion(),
      });
      return { ok: true, value };
    } catch (error) {
      return { ok: false, error: rpcErrorOf(error) };
    }
  };

  const upgradeRpc = (
    input: NodeUpgradeRpcInput | undefined,
    trustedRegistry: boolean,
  ): Promise<RpcResult<NodeUpgradeResult>> => {
    if (deps.isClosed()) {
      return Promise.resolve({ ok: false, error: { code: 'invalid', message: 'daemon is closed; rejecting upgrade request' } });
    }
    if (deps.installMode === 'source') {
      return Promise.resolve({
        ok: false,
        error: {
          code: 'source_mode',
          message: SOURCE_MODE_UPGRADE_MESSAGE,
        },
      });
    }
    if (upgradeActive || upgradeInFlight !== undefined) {
      return Promise.resolve({
        ok: false,
        error: { code: 'invalid', message: 'upgrade is already in progress or committed awaiting exit; rejecting concurrent request' },
      });
    }
    if (deps.prepareUpgradeReplacement === undefined) {
      return Promise.resolve({
        ok: false,
        error: {
          code: 'not_supported',
          message: 'daemon has no upgrade replacement host configured (prepareUpgradeReplacement missing); rejecting upgrade',
        },
      });
    }
    const prepareReplacement = deps.prepareUpgradeReplacement;
    /** Leave the upgrade state: reopen the drain gate and let the connection manager reconnect. */
    const resumeNormal = (): void => {
      upgradeActive = false;
      suspendReconnect = false;
      deps.applyDraining(false);
      deps.onResumeReconnect();
    };
    const run = (async (): Promise<RpcResult<NodeUpgradeResult>> => {
      await Promise.resolve();
      upgradeActive = true;
      suspendReconnect = true;
      try {
        const parsed = assertUpgradeRpcInput(input);
        const registryUrl = resolveUpgradeRegistry(parsed?.registryUrl, trustedRegistry);
        const value = await performNodeUpgrade(deps.dataDir, {
          ...(parsed?.targetVersion !== undefined ? { targetVersion: parsed.targetVersion } : {}),
          ...(registryUrl !== undefined ? { registryUrl } : {}),
          ...(parsed?.force === true ? { force: true } : {}),
          ...(parsed?.attemptId !== undefined ? { attemptId: parsed.attemptId } : {}),
          currentVersion: getNodeVersion(),
          prepareReplacement,
          getActiveExecCount: deps.getActiveWorkloadCount,
          setDraining: deps.applyDraining,
          onScheduleShutdown: deps.onUpgradeReplaced,
        });
        if (value.upgraded) return { ok: true, value };
        resumeNormal();
        return { ok: true, value };
      } catch (error) {
        // An unconfirmed commit keeps the daemon drained and suspended: the candidate may have taken over.
        if (!isCommitUnconfirmed(error)) resumeNormal();
        return { ok: false, error: rpcErrorOf(error) };
      } finally {
        upgradeInFlight = undefined;
      }
    })();
    upgradeInFlight = run;
    return run;
  };

  return {
    checkUpgradeRpc,
    upgradeRpc,
    checkUpgrade: (input?, trustedRegistry?) => unwrapRpc(checkUpgradeRpc(input, trustedRegistry === true)),
    upgrade: (input?, trustedRegistry?) => unwrapRpc(upgradeRpc(input, trustedRegistry === true)),
    confirmUpgrade: async (commit: NodeUpgradeCommit): Promise<void> => {
      const validated = assertUpgradeCommit(commit);
      if (deps.pendingActivation === true) {
        const expectedAttempt = deps.upgradeAttemptId;
        if (
          (expectedAttempt !== undefined && validated.attemptId !== expectedAttempt) ||
          validated.version !== getNodeVersion() ||
          validated.pid !== process.pid
        ) {
          throw invalidError(
            `confirmUpgrade does not match this candidate daemon, rejecting activation (attemptId=${validated.attemptId}, version=${validated.version}, pid=${validated.pid}; expected attemptId=${expectedAttempt ?? '(unspecified)'}, version=${getNodeVersion()}, pid=${process.pid})`,
          );
        }
      }
      upgradeCommit = validated;
      deps.applyDraining(false);
      deps.onCommitConfirmed();
    },
    isUpgrading: () => upgradeActive,
    isReconnectSuspended: () => suspendReconnect,
    getUpgradeCommit: () => upgradeCommit,
  };
}
