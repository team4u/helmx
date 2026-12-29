import { HelmxError } from '@helmx/protocol'

export interface SpawnCoordinates {
  requestNodeId?: string
  requestCwd?: string
  parentNodeId?: string
  parentCwd?: string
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
