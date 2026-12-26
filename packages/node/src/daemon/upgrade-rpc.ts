/**
 * Daemon upgrade RPC input validation and state machine (`nodeCheckUpgrade`, `nodeUpgrade`, `confirmUpgrade`).
 */
import process from 'node:process';
import {
  compileValidator,
  errorMessageOf,
  omitUndefined,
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
  filterRpcRegistryUrl,
} from '@helmx/env-io';
import {
  checkNodeUpgrade,
  getNodeVersion,
  performNodeUpgrade,
  type PerformNodeUpgradeOptions,
} from './upgrader.js';

const invalidError = (message: string): Error => Object.assign(new Error(message), { code: 'invalid' });
const VERSION_OR_ATTEMPT = s.string({ minLength: 1, maxLength: 128 });
const UPGRADE_CHECK_VALIDATOR = compileValidator<NodeUpgradeCheckInput>(s.object({ registryUrl: s.optional(s.string()) }));
const UPGRADE_RPC_VALIDATOR = compileValidator<NodeUpgradeRpcInput>(
  s.object({
    targetVersion: s.optional(s.string()),
    registryUrl: s.optional(s.string()),
    force: s.optional(s.boolean()),
    attemptId: s.optional(VERSION_OR_ATTEMPT),
  }),
);
const UPGRADE_COMMIT_VALIDATOR = compileValidator<NodeUpgradeCommit>(
  s.object({
    attemptId: VERSION_OR_ATTEMPT,
    version: VERSION_OR_ATTEMPT,
    previousVersion: VERSION_OR_ATTEMPT,
    pid: s.integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  }),
);

function parseUpgradeOrThrow<T>(validator: ReturnType<typeof compileValidator<T>>, input: unknown, label: string): T {
  if (!validator.check(input)) {
    const first = validator.errors(input)[0];
    throw invalidError(`${first?.instancePath ? `${label}${first.instancePath}` : label}: ${first?.message ?? 'invalid value'}`);
  }
  return input;
}

function rpcErrorOf(error: unknown): RpcEnvError {
  const message = errorMessageOf(error);
  const rec = error as { code?: unknown; retryAfterMs?: unknown } | null;
  const code = error instanceof UpgradeCooldownError ? 'cooldown' : error instanceof UpgradeRejectedError ? 'invalid' : rec?.code;
  switch (code) {
    case 'cooldown': {
      const delay = rec?.retryAfterMs;
      if (typeof delay === 'number' && Number.isFinite(delay) && delay > 0) return { code, message, retryAfterMs: Math.ceil(delay) };
      return { code, message };
    }
    case 'invalid': case 'not_supported': case 'source_mode': case 'aborted': return { code, message };
    default: return { code: 'unknown', message };
  }
}

function isCommitUnconfirmed(error: unknown): boolean {
  let cur: unknown = error;
  for (let depth = 0; depth < 8 && cur !== undefined && cur !== null; depth += 1) {
    if (cur instanceof UpgradeCommitUnconfirmedError) return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

function registryOptions(url: string | undefined, trusted: boolean) {
  const registryUrl = trusted ? (url || undefined) : filterRpcRegistryUrl(url);
  return omitUndefined({ registryUrl, currentVersion: getNodeVersion() });
}

async function unwrapRpc<T>(result: Promise<RpcResult<T>>): Promise<T> {
  const settled = await result;
  if (settled.ok) return settled.value;
  const { code, message, retryAfterMs } = settled.error;
  throw Object.assign(new Error(message), omitUndefined({ code, retryAfterMs }));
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
}

export interface DaemonUpgradeController {
  checkUpgradeRpc(input: NodeUpgradeCheckInput | undefined, trustedRegistry: boolean): Promise<RpcResult<NodeUpgradeCheckResult>>;
  upgradeRpc(input: NodeUpgradeRpcInput | undefined, trustedRegistry: boolean): Promise<RpcResult<NodeUpgradeResult>>;
  checkUpgrade(input?: NodeUpgradeCheckInput, trustedRegistry?: boolean): Promise<NodeUpgradeCheckResult>;
  upgrade(input?: NodeUpgradeRpcInput, trustedRegistry?: boolean): Promise<NodeUpgradeResult>;
  confirmUpgrade(commit: NodeUpgradeCommit): Promise<void>;
  isUpgrading(): boolean;
  getUpgradeCommit(): NodeUpgradeCommit | undefined;
}

export function createDaemonUpgradeController(deps: DaemonUpgradeControllerDeps): DaemonUpgradeController {
  let upgradePhase: 'idle' | 'starting' | 'active' = 'idle';
  let upgradeCommit: NodeUpgradeCommit | undefined;

  const checkUpgradeRpc: DaemonUpgradeController['checkUpgradeRpc'] = async (input, trusted) => {
    try {
      const parsed = parseUpgradeOrThrow(UPGRADE_CHECK_VALIDATOR, input ?? {}, 'upgradeCheck');
      return { ok: true, value: await checkNodeUpgrade(deps.dataDir, registryOptions(parsed.registryUrl, trusted)) };
    } catch (error) {
      return { ok: false, error: rpcErrorOf(error) };
    }
  };

  const upgradeRpc: DaemonUpgradeController['upgradeRpc'] = async (input, trusted) => {
    const reject = (code: RpcEnvError['code'], message: string) => ({ ok: false as const, error: { code, message } });
    if (deps.isClosed()) return reject('invalid', 'daemon is closed; rejecting upgrade request');
    if (deps.installMode === 'source') return reject('source_mode', SOURCE_MODE_UPGRADE_MESSAGE);
    if (upgradePhase !== 'idle') return reject('invalid', 'upgrade is already in progress or committed awaiting exit; rejecting concurrent request');
    const prepareReplacement = deps.prepareUpgradeReplacement;
    if (!prepareReplacement) return reject('not_supported', 'daemon has no upgrade replacement host configured (prepareUpgradeReplacement missing); rejecting upgrade');

    // Reserve synchronously. Only the active phase suspends reconnect, including an unconfirmed handoff.
    upgradePhase = 'starting';
    await Promise.resolve();
    upgradePhase = 'active';
    let yieldToCandidate = false;
    try {
      const { targetVersion, registryUrl, force, attemptId } = parseUpgradeOrThrow(UPGRADE_RPC_VALIDATOR, input ?? {}, 'upgrade');
      const value = await performNodeUpgrade(deps.dataDir, {
        ...omitUndefined({ targetVersion, attemptId, force: force || undefined }),
        ...registryOptions(registryUrl, trusted),
        prepareReplacement,
        getActiveExecCount: deps.getActiveWorkloadCount,
        setDraining: deps.applyDraining,
        onScheduleShutdown: deps.onUpgradeReplaced,
      });
      yieldToCandidate = value.upgraded;
      return { ok: true, value };
    } catch (error) {
      yieldToCandidate = isCommitUnconfirmed(error);
      return { ok: false, error: rpcErrorOf(error) };
    } finally {
      if (!yieldToCandidate) {
        upgradePhase = 'starting';
        try {
          deps.applyDraining(false);
          deps.onResumeReconnect();
        } finally {
          upgradePhase = 'idle';
        }
      }
    }
  };

  return {
    checkUpgradeRpc,
    upgradeRpc,
    checkUpgrade: (input?, trustedRegistry?) => unwrapRpc(checkUpgradeRpc(input, trustedRegistry === true)),
    upgrade: (input?, trustedRegistry?) => unwrapRpc(upgradeRpc(input, trustedRegistry === true)),
    confirmUpgrade: async (commit) => {
      const validated = parseUpgradeOrThrow(UPGRADE_COMMIT_VALIDATOR, commit, 'upgradeCommit');
      if (deps.pendingActivation === true) {
        const expectedAttempt = deps.upgradeAttemptId;
        if ((expectedAttempt !== undefined && validated.attemptId !== expectedAttempt) || validated.version !== getNodeVersion() || validated.pid !== process.pid) {
          throw invalidError(
            `confirmUpgrade does not match this candidate daemon, rejecting activation (attemptId=${validated.attemptId}, version=${validated.version}, pid=${validated.pid}; expected attemptId=${expectedAttempt ?? '(unspecified)'}, version=${getNodeVersion()}, pid=${process.pid})`,
          );
        }
      }
      upgradeCommit = validated;
      deps.applyDraining(false);
    },
    isUpgrading: () => upgradePhase === 'active',
    getUpgradeCommit: () => upgradeCommit,
  };
}
