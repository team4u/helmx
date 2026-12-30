import { randomBytes } from 'node:crypto'
import { errorMessageOf, HelmxError, MANUAL_NODE_UPGRADE, type NodeUpgradeCheckInput, type NodeUpgradeCheckResult, type NodeUpgradeResult } from '@helmx/protocol'
import { HelmxUpgradeBusyError, type NodeControlPort, type NodeMetadata } from '@helmx/envfabric'
import type { NodeCredentialPort } from '../../platform-ports.js'
import { isStrictSemVer, normalizeExplicitVersion, rpcFailureToHelmxError, safeJson, unwrapUpgradeCheckRpc, validateUpgradeResult } from '../semver.js'

export interface NodeUpgradeHost {
  readonly nodeControl: NodeControlPort
  readonly nodeCredentials: Pick<NodeCredentialPort, 'has'>
  readonly nodeUpgradeTimeoutMs: number
  readonly assertWritable?: () => void
}

function requireUpgradableNode(host: NodeUpgradeHost, nodeId: string): NodeMetadata {
  if (nodeId === 'local') throw new HelmxError('cannot_upgrade_local', 'local runs in-process with Hub; upgrade Hub to upgrade local', 400, { nodeId })
  if (!host.nodeCredentials.has(nodeId)) throw new HelmxError('not_found', `node not found: ${nodeId}`, 404, { nodeId })
  const node = host.nodeControl.get(nodeId)
  if (!node) throw new HelmxError('node_offline', `node offline: ${nodeId}`, 409, { nodeId })
  if (node.protocol.upgradeVersion === null) throw new HelmxError('node_upgrade_not_supported', `node ${nodeId} has no verified upgrade channel. ${MANUAL_NODE_UPGRADE}`, 501, { nodeId })
  return node
}

export async function checkNodeUpgrade(host: NodeUpgradeHost, nodeId: string, input: NodeUpgradeCheckInput = {}): Promise<NodeUpgradeCheckResult> {
  requireUpgradableNode(host, nodeId)
  try {
    return unwrapUpgradeCheckRpc(nodeId, await host.nodeControl.checkUpgrade(nodeId, input))
  } catch (error) {
    if (error instanceof HelmxError) throw error
    throw new HelmxError('node_upgrade_unavailable', `node ${nodeId} upgrade check call failed: ${errorMessageOf(error)}`, 502, { nodeId })
  }
}

export async function upgradeNode(
  host: NodeUpgradeHost, nodeId: string, input: { targetVersion?: string; registryUrl?: string; force?: boolean } = {},
): Promise<NodeUpgradeResult> {
  host.assertWritable?.()
  const node = requireUpgradableNode(host, nodeId)
  if (node.installMode === 'source') {
    throw new HelmxError('node_upgrade_source_mode', `node ${nodeId} is running in source/link mode (source_mode); npm self-upgrade is not supported — update the source repository and restart helmx-node manually`, 501, { nodeId, installMode: 'source', reason: 'source_mode' })
  }

  let targetVersion = input.targetVersion ? normalizeExplicitVersion(input.targetVersion) : undefined
  let previousVersion = node.version !== undefined && isStrictSemVer(node.version) ? node.version : undefined
  if (targetVersion === undefined || previousVersion === undefined) {
    const check = await checkNodeUpgrade(host, nodeId, input.registryUrl !== undefined ? { registryUrl: input.registryUrl } : {})
    if (requireUpgradableNode(host, nodeId).connectionEpoch !== node.connectionEpoch) {
      throw new HelmxError('node_connection_changed', `node ${nodeId} reconnected during upgrade check. Retry the upgrade.`, 409, { nodeId })
    }
    targetVersion ??= normalizeExplicitVersion(check.latestVersion)
    previousVersion ??= normalizeExplicitVersion(check.currentVersion)
  }

  const attemptId = randomBytes(16).toString('hex')
  let waiter: ReturnType<NodeControlPort['beginUpgrade']>
  try {
    waiter = host.nodeControl.beginUpgrade(nodeId, { attemptId, targetVersion, previousVersion, timeoutMs: host.nodeUpgradeTimeoutMs })
  } catch (error) {
    if (error instanceof HelmxUpgradeBusyError) throw new HelmxError('node_upgrade_busy', error.message, 409, { nodeId })
    throw error
  }

  const unconfirmed = (cause: unknown, lead: string) =>
    new HelmxError('node_upgrade_unconfirmed', `node ${nodeId} upgrade to ${targetVersion} ${lead}: ${errorMessageOf(cause)}`, 502, { nodeId, attemptId, targetVersion })

  try {
    const rpcPromise = host.nodeControl
      .requestUpgrade(nodeId, {
        targetVersion,
        ...(input.registryUrl !== undefined ? { registryUrl: input.registryUrl } : {}),
        ...(input.force !== undefined ? { force: input.force } : {}),
        attemptId,
      })
      .then(
        (outcome) => outcome.kind === 'transportClosed'
          ? { kind: 'rpcError' as const, error: new Error('in-flight nodeUpgrade call closed because the old socket was preempted (birpc $close rejection was swallowed into undefined by onGeneralError)') }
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

    const first = await Promise.race([commitPromise, rpcPromise])
    if (first.kind === 'commit') return first.value
    if (first.kind === 'waiterError') throw unconfirmed(first.error, 'result unconfirmed')
    if (first.kind === 'rpcError') {
      const settled = await commitPromise
      if (settled.kind === 'commit') return settled.value
      throw unconfirmed(settled.error, `upgrade trigger failed and unconfirmed (transport disconnected): ${first.error instanceof Error ? first.error.message : String(first.error)}`)
    }

    const rpcResult = first.value
    if (!isRpcResultEnvelope(rpcResult)) {
      throw new HelmxError('node_upgrade_invalid_result', `node ${nodeId} upgrade returned invalid RpcResult (non-object or malformed ok/error): ${safeJson(rpcResult)}`, 502, { nodeId, attemptId, targetVersion })
    }
    if (rpcResult.ok !== true) throw rpcFailureToHelmxError(nodeId, 'upgrade', rpcResult.error as { code: string; message: string })
    const value = validateUpgradeResult(nodeId, rpcResult.value as NodeUpgradeResult)
    if (!value.ok) throw new HelmxError('node_upgrade_failed', `node ${nodeId} reported upgrade incomplete`, 502, { nodeId, attemptId, targetVersion })
    if (value.upgraded === false) {
      if (input.force === true) {
        throw new HelmxError('node_upgrade_invalid_result', `node ${nodeId} returned a no-op result for a forced upgrade (force does not accept no-op): ${safeJson(value)}`, 502, { nodeId, attemptId, targetVersion })
      }
      if (value.previousVersion !== targetVersion || value.targetVersion !== targetVersion) {
        throw new HelmxError('node_upgrade_invalid_result', `node ${nodeId} upgrade no-op result does not match pinned target (expected previous/target=${targetVersion}, got previous=${value.previousVersion}, target=${value.targetVersion})`, 502, { nodeId, attemptId, targetVersion, result: value })
      }
      return value
    }
    const settled = await commitPromise
    if (settled.kind === 'commit') return settled.value
    throw unconfirmed(settled.error, 'result unconfirmed')
  } finally {
    waiter.cancel(new HelmxError('node_upgrade_cancelled', `upgrade waiter for node ${nodeId} terminated`, 502))
  }
}

function isRpcResultEnvelope(value: unknown): value is { ok: boolean; value?: unknown; error?: unknown } {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const v = value as Record<string, unknown>
  return typeof v['ok'] === 'boolean' && (v['ok'] === true || (v['error'] !== null && typeof v['error'] === 'object' && !Array.isArray(v['error'])))
}
