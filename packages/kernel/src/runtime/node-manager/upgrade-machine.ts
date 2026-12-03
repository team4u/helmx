/**
 * BYOM node upgrade check and single-race upgrade state machine.
 *
 * Races the control port's narrow `requestUpgrade` operation against the fabric's upgrade commit waiter exactly
 * once, preserving bounded timeout, transport-preemption wait-for-commit semantics, strict version validation,
 * and guaranteed waiter cleanup on every non-commit exit path. The state machine only ever sees frozen node
 * metadata and the two explicit upgrade operations (`checkUpgrade` / `requestUpgrade`) — never a raw rpc handle.
 */
import { randomBytes } from 'node:crypto'
import {
  HelmxError,
  type NodeUpgradeCheckInput,
  type NodeUpgradeCheckResult,
  type NodeUpgradeResult,
  type RpcResult,
} from '@helmx/protocol'
import { HelmxUpgradeBusyError, type NodeControlPort, type NodeMetadata } from '@helmx/envfabric'
import type { ExecutionTargetPort } from '../execution-ports.js'
import {
  isStrictSemVer,
  normalizeExplicitVersion,
  rpcFailureToHelmxError,
  safeJson,
  unwrapUpgradeCheckRpc,
  validateUpgradeResult,
} from '../semver.js'

/**
 * Raw node RpcResult shapes (type reference for `nodeControl.checkUpgrade` returns; `undefined` when the daemon
 * replied nothing usable). Validated uniformly via unwrap* helpers in semver.ts (invalid shapes yield 502, never
 * passing through dirty data).
 */
type UpgradeRpcCheck = RpcResult<NodeUpgradeCheckResult> | undefined

export interface NodeUpgradeHost {
  /** Narrow execution port (online facts / node platform). */
  readonly envFabric: ExecutionTargetPort
  /** Node control port (frozen metadata lookup, explicit upgrade operations, upgrade commit waiter). */
  readonly nodeControl: NodeControlPort
  readonly hasNode: (nodeId: string) => boolean
  readonly nodeUpgradeTimeoutMs: number
  readonly assertWritable: () => void
}

/** Upgrade preflight: reject local, 404 unknown, 409 offline; returns the node's frozen metadata (no transport handles). */
function requireUpgradableNode(host: NodeUpgradeHost, nodeId: string): NodeMetadata {
  if (nodeId === 'local') {
    throw new HelmxError('cannot_upgrade_local', 'local runs in-process with Hub; upgrade Hub to upgrade local', 400, { nodeId })
  }
  if (!host.hasNode(nodeId)) {
    throw new HelmxError('not_found', `node not found: ${nodeId}`, 404, { nodeId })
  }
  const node = host.nodeControl.get(nodeId)
  if (node === undefined) {
    throw new HelmxError('node_offline', `node offline: ${nodeId}`, 409, { nodeId })
  }
  return node
}

/**
 * Check available updates for a node (GET /api/nodes/:id/upgrade/check): forwards nodeCheckUpgrade RPC
 * and validates both RpcResult and payload boundaries.
 * - local: 400 (unsupported); unknown node: 404; offline: 409;
 * - node does not support upgrades: 501; RPC transport error / invalid result: 400/502.
 */
export async function checkNodeUpgrade(
  host: NodeUpgradeHost,
  nodeId: string,
  input: NodeUpgradeCheckInput = {},
): Promise<NodeUpgradeCheckResult> {
  const node = requireUpgradableNode(host, nodeId)
  // `upgradeSupport` reflects the daemon's registration declaration (`capabilities.upgrades`), never proxy probing.
  if (!node.upgradeSupport.check) {
    throw new HelmxError('node_upgrade_not_supported', `node ${nodeId} does not support upgrades (outdated @helmx/node)`, 501, { nodeId })
  }
  let result: UpgradeRpcCheck
  try {
    // Narrow control-port operation (the only preflight RPC the control plane may issue); offline / unsupported
    // throw explicit HelmxErrors that pass through untouched.
    result = await host.nodeControl.checkUpgrade(nodeId, input)
  } catch (error) {
    if (error instanceof HelmxError) throw error
    throw new HelmxError(
      'node_upgrade_unavailable',
      `node ${nodeId} upgrade check call failed: ${error instanceof Error ? error.message : String(error)}`,
      502,
      { nodeId },
    )
  }
  return unwrapUpgradeCheckRpc(nodeId, result)
}

/**
 * Trigger a node upgrade (POST /api/nodes/:id/upgrade):
 * - Explicit manual upgrades reject confirmed `installMode === 'source'` nodes immediately (501
 *   `node_upgrade_source_mode`), while still allowing legacy daemons that omit `installMode`
 *   so operators can explicitly bootstrap older release daemons.
 * 1. Resolve exact targetVersion and previousVersion (never fabricates 'unknown');
 * 2. Arm the fabric upgrade waiter first, then invoke the control port's `requestUpgrade` and race once;
 * 3. Valid no-op return (ok/upgraded:false) -> cancel waiter and return verbatim;
 * 4. RPC failure / invalid result -> cancel waiter and fail; underlying socket disconnect -> keep waiting for
 *    commit confirmation rather than faking success; timeout without confirmation -> 502 unconfirmed error;
 * 5. All non-commit exit paths clean up the waiter in finally (never leaving future upgrades permanently busy).
 */
export async function upgradeNode(
  host: NodeUpgradeHost,
  nodeId: string,
  input: { targetVersion?: string; registryUrl?: string; force?: boolean } = {},
): Promise<NodeUpgradeResult> {
  host.assertWritable()
  const node = requireUpgradableNode(host, nodeId)
  if (node.installMode === 'source') {
    throw new HelmxError(
      'node_upgrade_source_mode',
      `node ${nodeId} is running in source/link mode (source_mode); npm self-upgrade is not supported — update the source repository and restart helmx-node manually`,
      501,
      { nodeId, installMode: 'source', reason: 'source_mode' },
    )
  }
  if (!node.upgradeSupport.upgrade) {
    throw new HelmxError('node_upgrade_not_supported', `node ${nodeId} does not support upgrades (outdated @helmx/node)`, 501, { nodeId })
  }
  const { targetVersion, previousVersion } = await resolveUpgradeVersions(host, nodeId, node.version, input)
  const attemptId = randomBytes(16).toString('hex')
  let waiter: ReturnType<NodeControlPort['beginUpgrade']>
  try {
    waiter = host.nodeControl.beginUpgrade(nodeId, {
      attemptId,
      targetVersion,
      previousVersion,
      timeoutMs: host.nodeUpgradeTimeoutMs,
    })
  } catch (error) {
    if (error instanceof HelmxUpgradeBusyError) {
      throw new HelmxError('node_upgrade_busy', error.message, 409, { nodeId })
    }
    throw error
  }
  // Ensure non-commit exit paths always clean up the waiter so future upgrades do not stay locked.
  const finallyCancel = (): void => {
    waiter.cancel(new HelmxError('node_upgrade_cancelled', `upgrade waiter for node ${nodeId} terminated`, 502))
  }
  try {
    return await settleUpgradeAttempt(nodeId, host.nodeControl, {
      targetVersion,
      attemptId,
      input,
      waiter,
    })
  } finally {
    finallyCancel()
  }
}

/** Resolve target and baseline versions: normalize explicit target, or fetch missing values via check RPC (never fabricates). */
async function resolveUpgradeVersions(
  host: NodeUpgradeHost,
  nodeId: string,
  nodeVersion: string | undefined,
  input: { targetVersion?: string; registryUrl?: string },
): Promise<{ targetVersion: string; previousVersion: string }> {
  // Explicit target version: trim + strip single v prefix + strict SemVer; normalized value is used consistently
  // for attempt creation, RPC call, and commit reconciliation (all three share the same source).
  const explicitTarget =
    input.targetVersion !== undefined && input.targetVersion !== ''
      ? normalizeExplicitVersion(input.targetVersion)
      : undefined
  let targetVersion = explicitTarget
  let previousVersion = nodeVersion !== undefined && isStrictSemVer(nodeVersion) ? nodeVersion : undefined
  if (targetVersion === undefined || previousVersion === undefined) {
    const check = await checkNodeUpgrade(host, nodeId, {
      ...(input.registryUrl !== undefined ? { registryUrl: input.registryUrl } : {}),
    })
    if (targetVersion === undefined) targetVersion = normalizeExplicitVersion(check.latestVersion)
    if (previousVersion === undefined) previousVersion = normalizeExplicitVersion(check.currentVersion)
  }
  return { targetVersion: targetVersion!, previousVersion: previousVersion! }
}

/**
 * Settle a single upgrade attempt (extracted from upgradeNode to cap nesting depth at 4 levels).
 *
 * Race semantics invariant: RPC and waiter (commit / timeout) race only once; afterward only commitPromise is awaited
 * (the waiter owns its bounded timer); never re-race an already-settled rpcPromise (which replays the same failure
 * immediately and would prematurely turn a post-disconnect wait-for-commit into a terminal failure).
 * birpc $close sets $closed first and rejects in-flight calls; ws-gateway's onGeneralError returning true swallows that
 * rejection into resolve(undefined). Thus only when reply is undefined AND the rpc instance used for this call is actually
 * closed do we treat it as transport interruption (e.g. preempted by new connection on old socket) and wait for commit;
 * any other invalid reply still fails 502 instead of hanging.
 */
async function settleUpgradeAttempt(
  nodeId: string,
  nodeControl: Pick<NodeControlPort, 'requestUpgrade'>,
  plan: {
    targetVersion: string
    attemptId: string
    input: { targetVersion?: string; registryUrl?: string; force?: boolean }
    waiter: { result: Promise<NodeUpgradeResult> }
  },
): Promise<NodeUpgradeResult> {
  const { targetVersion, attemptId, input, waiter } = plan
  // The control port reports a preempted transport explicitly (`transportClosed`) instead of exposing the raw
  // birpc handle / `$closed`; it is mapped to the same transport-interrupted error the state machine always used.
  // A `node_upgrade_not_supported` rejection is a capability fact (node did not declare / expose the RPC): it
  // terminates the attempt immediately as 501 and never enters the transport-interrupted wait-for-commit path.
  const rpcPromise = nodeControl
    .requestUpgrade(nodeId, {
      targetVersion,
      ...(input.registryUrl !== undefined ? { registryUrl: input.registryUrl } : {}),
      ...(input.force !== undefined ? { force: input.force } : {}),
      attemptId,
    })
    .then(
      (outcome) =>
        outcome.kind === 'transportClosed'
          ? {
              kind: 'rpcError' as const,
              error: new Error(
                'in-flight nodeUpgrade call closed because the old socket was preempted (birpc $close rejection was swallowed into undefined by onGeneralError)',
              ),
            }
          : { kind: 'rpc' as const, value: outcome.value },
      (error: unknown) => {
        if (error instanceof HelmxError && error.code === 'node_upgrade_not_supported') throw error
        return { kind: 'rpcError' as const, error }
      },
    )
  const commitPromise = waiter.result.then(
    (value) => ({ kind: 'commit' as const, value }),
    (error: unknown) => ({ kind: 'waiterError' as const, error }),
  )
  // When RPC finishes after commit wins the race, the losing branch isn't read again, so pre-attaching `.then`
  // turns any late rejection into a plain value with zero unhandled-rejection risk.
  const first = await Promise.race([commitPromise, rpcPromise])
  if (first.kind === 'commit') {
    return first.value
  }
  if (first.kind === 'waiterError') {
    // Waiter terminated (timeout/cancel) before RPC returned: upgrade result unconfirmed.
    throw unconfirmedError(nodeId, targetVersion, attemptId, first.error, 'result unconfirmed')
  }
  if (first.kind === 'rpcError') {
    // Transport disconnected (expected when old socket is preempted by reconnecting process): not terminal—keep waiting
    // for commit (new connection registers with attemptId).
    const failure = first.error instanceof Error ? first.error.message : String(first.error)
    const settled = await commitPromise
    if (settled.kind === 'commit') return settled.value
    throw unconfirmedError(
      nodeId,
      targetVersion,
      attemptId,
      settled.error,
      `upgrade trigger failed and unconfirmed (transport disconnected): ${failure}`,
    )
  }
  // first.kind === 'rpc': structured reply from node (validate and handle no-op vs started upgrade).
  return settleStructuredRpcReply(nodeId, { targetVersion, attemptId, input }, commitPromise, first.value)
}

/** Construct unified unconfirmed-result error (502; attaches attemptId and targetVersion diagnostics). */
function unconfirmedError(
  nodeId: string,
  targetVersion: string,
  attemptId: string,
  cause: unknown,
  lead: string,
): HelmxError {
  const message = cause instanceof Error ? cause.message : String(cause)
  return new HelmxError(
    'node_upgrade_unconfirmed',
    `node ${nodeId} upgrade to ${targetVersion} ${lead}: ${message}`,
    502,
    { nodeId, attemptId, targetVersion },
  )
}

/** Settle structured RPC reply from node: 502 invalid shape / rethrow structured rejection / verify no-op / wait for commit if started. */
async function settleStructuredRpcReply(
  nodeId: string,
  plan: { targetVersion: string; attemptId: string; input: { force?: boolean } },
  commitPromise: Promise<{ kind: 'commit'; value: NodeUpgradeResult } | { kind: 'waiterError'; error: unknown }>,
  rpcResult: unknown,
): Promise<NodeUpgradeResult> {
  const { targetVersion, attemptId } = plan
  // Validate RpcResult envelope first (object / boolean ok / valid value or error.code+message); invalid shapes fail with 502.
  if (!isRpcResultEnvelope(rpcResult)) {
    throw new HelmxError(
      'node_upgrade_invalid_result',
      `node ${nodeId} upgrade returned invalid RpcResult (non-object or malformed ok/error): ${safeJson(rpcResult)}`,
      502,
      { nodeId, attemptId, targetVersion },
    )
  }
  if (rpcResult.ok !== true) {
    // Node returned a structured rejection (not_supported / invalid / ...): fail explicitly.
    throw rpcFailureToHelmxError(nodeId, 'upgrade', rpcResult.error as { code: string; message: string })
  }
  const value = validateUpgradeResult(nodeId, rpcResult.value as NodeUpgradeResult)
  if (!value.ok) {
    throw new HelmxError('node_upgrade_failed', `node ${nodeId} reported upgrade incomplete`, 502, { nodeId, attemptId, targetVersion })
  }
  if (value.upgraded === false) {
    return settleNoOpReply(nodeId, plan, value)
  }
  // Node reported upgrade workflow started: the only valid terminal confirmation is a matching commit.
  // Await only commitPromise here (waiter carries its own bounded timer; never re-race an already-settled RPC).
  const settled = await commitPromise
  if (settled.kind === 'commit') return settled.value
  throw unconfirmedError(nodeId, targetVersion, attemptId, settled.error, 'result unconfirmed')
}

/** Verify a no-op reply (no valid no-op under force; reported versions must match the pinned target). */
function settleNoOpReply(
  nodeId: string,
  plan: { targetVersion: string; attemptId: string; input: { force?: boolean } },
  value: NodeUpgradeResult,
): NodeUpgradeResult {
  const { targetVersion, attemptId, input } = plan
  // Node explicitly reported no-op (e.g. already at target version): requires ok:true and both previous/target
  // matching the pinned target (never trust mismatched reports); under force there is no valid no-op
  // (force reinstall must produce an upgrade), so reject unconditionally with 502.
  if (input.force === true) {
    throw new HelmxError(
      'node_upgrade_invalid_result',
      `node ${nodeId} returned a no-op result for a forced upgrade (force does not accept no-op): ${safeJson(value)}`,
      502,
      { nodeId, attemptId, targetVersion },
    )
  }
  if (value.previousVersion !== targetVersion || value.targetVersion !== targetVersion) {
    throw new HelmxError(
      'node_upgrade_invalid_result',
      `node ${nodeId} upgrade no-op result does not match pinned target (expected previous/target=${targetVersion}, got previous=${value.previousVersion}, target=${value.targetVersion})`,
      502,
      { nodeId, attemptId, targetVersion, result: value },
    )
  }
  return value
}

/** RpcResult boundary shape predicate (used by upgrade structured reply flow; detailed checks live in unwrap / validate helpers). */
function isRpcResultEnvelope(value: unknown): value is { ok: boolean; value?: unknown; error?: unknown } {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const v = value as Record<string, unknown>
  if (typeof v['ok'] !== 'boolean') return false
  if (v['ok'] === false && (v['error'] === null || typeof v['error'] !== 'object' || Array.isArray(v['error']))) return false
  return true
}
