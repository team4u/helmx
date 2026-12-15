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

  it('supports optional installMode, autoUpgrade phases, and TCP tunnel DTOs', () => {
    const mode: NodeInstallMode = 'source'
    const phases: readonly NodeAutoUpgradePhase[] = ['pending', 'upgrading', 'failed', 'source_skipped', 'unknown_mode', 'not_supported']
    const autoUpgrade: NodeAutoUpgradeStatus = { status: 'source_skipped', targetVersion: '0.2.0', attempts: 0, updatedAt: 1_700_000_000_000, reason: 'source_mode' }
    const unknownModeUpgrade: NodeAutoUpgradeStatus = { status: 'unknown_mode', targetVersion: '0.2.0', attempts: 0, updatedAt: 1_700_000_000_000, reason: 'unknown_mode: legacy node did not report installMode' }
    const legacyNode: NodeInfo = { id: 'legacy-1', kind: 'byom', online: true }
    const legacySkippedNode: NodeInfo = { id: 'legacy-2', kind: 'byom', online: true, autoUpgrade: unknownModeUpgrade }
    const modernNode: NodeInfo = { id: 'dev-1', kind: 'byom', online: true, installMode: mode, autoUpgrade }
    const reg: NodeRegisterInput = { nodeId: 'dev-1', token: 'dev-1:s', hostname: 'devbox', platform: 'linux', installMode: mode }
    const legacyReg: NodeRegisterInput = { nodeId: 'legacy-1', token: 'legacy-1:s', hostname: 'oldbox', platform: 'linux' }
    const tcp: NodeTunnelTarget = { host: '127.0.0.1', port: 8080 }
    const openInput: NodeTunnelOpenInput = { tunnelId: 't-tcp', host: '127.0.0.1', port: 8080 }

    assert.deepEqual(phases, ['pending', 'upgrading', 'failed', 'source_skipped', 'unknown_mode', 'not_supported'])
    assert.deepEqual(
      [legacyNode.installMode, legacyNode.autoUpgrade, legacySkippedNode.installMode, legacySkippedNode.autoUpgrade?.status, modernNode.installMode, modernNode.autoUpgrade?.status, reg.installMode, legacyReg.installMode, tcp.port, openInput.tunnelId],
      [undefined, undefined, undefined, 'unknown_mode', 'source', 'source_skipped', 'source', undefined, 8080, 't-tcp'],
    )
  })
})
