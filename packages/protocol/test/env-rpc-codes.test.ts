import { NODE_RPC_OFFER, isNodeProtocol, isNodeRpcRange, negotiateNodeProtocol, nodeRpcAllowed } from '../src/index.js'
import { describe, it } from 'vitest'
import assert from 'node:assert/strict'
import type {
  NodeAutoUpgradePhase,
  NodeAutoUpgradeStatus,
  NodeEnvRpcFunctions,
  NodeInfo,
  NodeInstallMode,
  NodeRegisterInput,
  NodeTunnelErrorCode,
  NodeTunnelOpenInput,
  NodeTunnelTarget,
  NodeUpgradeErrorCode,
  RpcEnvError,
  RpcExecutionErrorCode,
  RpcFileErrorCode,
} from '../src/index.js'

describe('env-rpc error codes, installMode/autoUpgrade, and tunnel DTO contracts', () => {
  it('partitions node_draining / source_mode / aborted across RpcExecutionErrorCode, NodeTunnelErrorCode, and RpcFileErrorCode', () => {
    const execCodes: readonly RpcExecutionErrorCode[] = ['node_draining', 'aborted']
    const tunnelCodes: readonly NodeTunnelErrorCode[] = ['node_draining', 'aborted']
    const upgradeCode: NodeUpgradeErrorCode = 'source_mode'
    const fileAborted: RpcFileErrorCode = 'aborted'
    assert.deepEqual([execCodes, tunnelCodes, upgradeCode, fileAborted], [['node_draining', 'aborted'], ['node_draining', 'aborted'], 'source_mode', 'aborted'])

    // @ts-expect-error node_draining is not a file operation error code
    const badDrainingFile: RpcFileErrorCode = 'node_draining'
    // @ts-expect-error source_mode is not a file operation error code
    const badSourceFile: RpcFileErrorCode = 'source_mode'
    void badDrainingFile
    void badSourceFile

    const drainingError: RpcEnvError = { code: 'node_draining', message: 'daemon is draining (upgrade in progress), rejecting new commands' }
    const sourceError: RpcEnvError = { code: upgradeCode, message: 'source_mode: manual restart required' }
    const rpc = {
      envExec: async (): Promise<{ ok: false; error: RpcEnvError }> => ({ ok: false, error: drainingError }),
      nodeTunnelOpen: async (): Promise<{ ok: false; error: RpcEnvError }> => ({ ok: false, error: drainingError }),
    } as unknown as Pick<NodeEnvRpcFunctions, 'envExec' | 'nodeTunnelOpen'>
    assert.deepEqual([drainingError.code, sourceError.code, typeof rpc.envExec], ['node_draining', 'source_mode', 'function'])
  })

  it('selects the highest common version independently and never grants a capability outside the intersection', () => {
    for (const range of [null, {}, { min: 0, max: 1 }, { min: 2, max: 1 }, { min: 1.5, max: 2 }, { min: 1, max: 2 ** 53 }]) {
      assert.equal(isNodeRpcRange(range), false)
    }
    const peer = { rpcRange: { min: 2, max: 5 }, upgradeRange: { min: 1, max: 4 }, capabilities: { ...NODE_RPC_OFFER.capabilities, envWatch: false } }
    const local = { rpcRange: { min: 1, max: 3 }, upgradeRange: { min: 4, max: 5 }, capabilities: { ...NODE_RPC_OFFER.capabilities, tunnel: false } }
    const selected = negotiateNodeProtocol(peer, local)
    assert.deepEqual([selected.rpcVersion, selected.upgradeVersion], [3, 4])
    assert.equal(isNodeProtocol(selected, peer, 4), true)
    assert.equal(isNodeProtocol(selected, peer, null), false)
    assert.equal(isNodeProtocol({ ...selected, rpcVersion: 6 }, peer, 4), false)
    assert.equal(isNodeProtocol({ ...selected, capabilities: NODE_RPC_OFFER.capabilities }, peer, 4), false)
    assert.equal(nodeRpcAllowed(selected, 'envWatchOpen'), false)
    assert.equal(nodeRpcAllowed(selected, 'nodeTunnelOpen'), false)
    assert.equal(nodeRpcAllowed(selected, 'envExec'), true)
    const onlyUpgrade = negotiateNodeProtocol(peer)
    assert.equal(nodeRpcAllowed(onlyUpgrade, 'envExec'), false)
    assert.equal(nodeRpcAllowed(onlyUpgrade, 'nodeUpgrade'), true)
    assert.equal(isNodeProtocol({ ...onlyUpgrade, capabilities: local.capabilities }, peer, 1), false)
    const onlyBusiness = negotiateNodeProtocol({ ...NODE_RPC_OFFER, upgradeRange: { min: 2, max: 2 } })
    assert.equal(nodeRpcAllowed(onlyBusiness, 'envExec'), true)
    assert.equal(nodeRpcAllowed(onlyBusiness, 'nodeCheckUpgrade'), false)
  })

  it('supports optional installMode, autoUpgrade phases, and TCP tunnel DTOs', () => {
    const mode: NodeInstallMode = 'source'
    const phases: readonly NodeAutoUpgradePhase[] = ['pending', 'upgrading', 'failed', 'source_skipped', 'unknown_mode', 'not_supported']
    const autoUpgrade: NodeAutoUpgradeStatus = { status: 'source_skipped', targetVersion: '0.2.0', attempts: 0, updatedAt: 1_700_000_000_000, reason: 'source_mode' }
    const unknownModeUpgrade: NodeAutoUpgradeStatus = { status: 'unknown_mode', targetVersion: '0.2.0', attempts: 0, updatedAt: 1_700_000_000_000, reason: 'unknown_mode: legacy node did not report installMode' }
    const legacyNode: NodeInfo = { id: 'legacy-1', kind: 'byom', online: true }
    const legacySkippedNode: NodeInfo = { id: 'legacy-2', kind: 'byom', online: true, autoUpgrade: unknownModeUpgrade }
    const modernNode: NodeInfo = { id: 'dev-1', kind: 'byom', online: true, installMode: mode, autoUpgrade }
    const reg: NodeRegisterInput = { ...NODE_RPC_OFFER, nodeId: 'dev-1', token: 'dev-1:s', hostname: 'devbox', platform: 'linux', installMode: mode }
    const legacyReg: NodeRegisterInput = { ...NODE_RPC_OFFER, nodeId: 'legacy-1', token: 'legacy-1:s', hostname: 'oldbox', platform: 'linux' }
    const tcp: NodeTunnelTarget = { host: '127.0.0.1', port: 8080 }
    const openInput: NodeTunnelOpenInput = { tunnelId: 't-tcp', host: '127.0.0.1', port: 8080 }

    assert.deepEqual(phases, ['pending', 'upgrading', 'failed', 'source_skipped', 'unknown_mode', 'not_supported'])
    assert.deepEqual(
      [legacyNode.installMode, legacyNode.autoUpgrade, legacySkippedNode.installMode, legacySkippedNode.autoUpgrade?.status, modernNode.installMode, modernNode.autoUpgrade?.status, reg.installMode, legacyReg.installMode, tcp.port, openInput.tunnelId],
      [undefined, undefined, undefined, 'unknown_mode', 'source', 'source_skipped', 'source', undefined, 8080, 't-tcp'],
    )
  })
})
