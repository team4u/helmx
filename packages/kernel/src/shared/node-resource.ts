import type { AgentSpawnRequest, ResourceRef } from '@helmx/protocol'

export function nodeResource(nodeId: string): ResourceRef {
  return { provider: 'core:nodes', kind: 'node', id: nodeId }
}

// Only the runtime can resolve resume aliases. Keep the calling plugin outside
// public request fields and consume its identity before hooks can rewrite them.
const spawnCallers = new WeakMap<AgentSpawnRequest, string>()

export function pluginSpawnRequest(request: AgentSpawnRequest, pluginId: string): AgentSpawnRequest {
  const copy = { ...request }
  spawnCallers.set(copy, pluginId)
  return copy
}

export function spawnCallerOf(request: AgentSpawnRequest): string | undefined {
  return spawnCallers.get(request)
}
