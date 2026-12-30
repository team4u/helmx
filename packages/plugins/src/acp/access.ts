import { HelmxError, type HelmxHostApi, type ResourceTick } from '@helmx/protocol'
import { actionResource, canAccess, fixedResource } from '../resource-access.js'
import { ACP_PLUGIN_ID, assertValidAgentId, type AcpAgentConfig, type AcpParkInput, type AcpProbeInput } from './contracts.js'

const parents = fixedResource(ACP_PLUGIN_ID, 'agents', 'manage').resolve()
export const agentResource = actionResource(ACP_PLUGIN_ID, 'agent', 'manage', ({ id }: { id: string }) => assertValidAgentId(id), parents)
// Reserved selectors cannot collide with a configured agent ID.
export const probeResource = actionResource(ACP_PLUGIN_ID, 'agent', 'manage', (input: AcpProbeInput) =>
  input.id === undefined ? '@probe' : assertValidAgentId(input.id), parents)
export const parkResource = actionResource(ACP_PLUGIN_ID, 'agent', 'control', (input: AcpParkInput) =>
  input.agentId === undefined ? '@pool' : assertValidAgentId(input.agentId), parents)

export function assertNode(host: HelmxHostApi, id: string, tick: ResourceTick, conversationId?: number) {
  host.assertResourceAccess([{ provider: 'core:nodes', kind: 'node', id }], tick, conversationId)
}

export function assertAgent(host: HelmxHostApi, id: string, tick: ResourceTick, conversationId?: number) {
  host.assertResourceAccess(agentResource.resolve({ id }, {}), tick, conversationId)
}

export function canReadBinding(host: HelmxHostApi, binding: { agentId: string; nodeId: string }, caller?: number) {
  return canAccess(() => {
    assertAgent(host, binding.agentId, 'read', caller)
    assertNode(host, binding.nodeId, 'read', caller)
  })
}

export function canReadAgent(host: HelmxHostApi, agent: AcpAgentConfig) {
  return canReadBinding(host, { agentId: agent.id, nodeId: agent.defaultNodeId })
}

// A transport callback or a queued opener can outlive the invocation that scheduled it.
export function guardExecution(host: HelmxHostApi, conversationId: number, agentId: string, nodeId: string) {
  const delegation = host.captureDelegation()
  if (delegation.query) throw new HelmxError('action_not_read_only', 'A query cannot execute ACP agents', 403)
  const checkConversation = host.guardConversationAccess(conversationId, 'run', delegation)
  return () => host.withDelegation(delegation, () => {
    checkConversation()
    assertAgent(host, agentId, 'run', conversationId)
    assertNode(host, nodeId, 'run', conversationId)
  })
}
