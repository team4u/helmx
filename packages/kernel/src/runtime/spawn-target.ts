import { HelmxError } from '@helmx/protocol'
import { resolveTargetPlatform, type TrustedNodePlatformSource } from './target-cwd.js'
import { cwdScopeViolationText } from './tools/cwd-scope.js'

export interface SpawnCoordinates {
  requestNodeId?: string
  requestCwd?: string
  parentNodeId?: string
  parentCwd?: string
}

export function assertParentCwdScope(parentConversationId: number, opts: SpawnCoordinates, trustedPlatform: TrustedNodePlatformSource): void {
  const parentNodeId = opts.parentNodeId ?? 'local'
  if (opts.requestNodeId !== undefined && opts.requestNodeId !== parentNodeId) {
    throw new HelmxError(
      'path_outside_workspace',
      `path_outside_workspace: requested nodeId '${opts.requestNodeId}' differs from parent conversation node '${parentNodeId}' (Profile.restrictToCwd)`,
      403, { parentConversationId, parentNodeId, requestedNodeId: opts.requestNodeId },
    )
  }
  if (opts.requestCwd !== undefined && opts.parentCwd !== undefined) {
    const parentPlatform = resolveTargetPlatform(parentNodeId, trustedPlatform)
    const violation = cwdScopeViolationText(opts.requestCwd, opts.parentCwd, parentPlatform, { allowRoot: true })
    if (violation !== undefined) {
      throw new HelmxError('path_outside_workspace', violation, 403, {
        parentConversationId,
        requestedCwd: opts.requestCwd,
        parentCwd: opts.parentCwd,
      })
    }
  }
}

interface SpawnTargetChainInput extends SpawnCoordinates {
  defaultCwd: string
  normalize: (cwd: string, nodeId: string) => string
}

/** Resolve at invocation time because agent_spawn hooks can rewrite the execution target. */
export function resolveSpawnTargetChain(input: SpawnTargetChainInput): { nodeId: string; sourceCwd: string } {
  const parentNodeId = input.parentNodeId ?? 'local'
  const nodeId = input.requestNodeId ?? parentNodeId
  const rawCwd = input.requestCwd ??
    (nodeId === parentNodeId ? input.parentCwd : undefined) ??
    (nodeId === 'local' ? input.defaultCwd : undefined)
  if (rawCwd === undefined) {
    throw new HelmxError('validation_error',
      `spawn targets remote node '${nodeId}' without a cwd. Specify cwd explicitly when there is no same-node parent directory.`,
      400, { nodeId })
  }
  return { nodeId, sourceCwd: input.normalize(rawCwd, nodeId) }
}
