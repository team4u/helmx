import { HelmxError, type HelmxHostApi, type ResourceDelegation, type ResourceTick } from '@helmx/protocol'
import { WORKFLOW_PLUGIN_ID } from '../reference-model.js'

export const DSL_VERSION = 1

type AccessHost = Pick<HelmxHostApi, 'assertResourceAccess'>

export function assertRunAccess(host: AccessHost, runId: string, tick: ResourceTick, conversationId?: number, delegation?: ResourceDelegation): void {
  // A new run has a server-generated id. Its collection is the narrowest grant available before launch.
  host.assertResourceAccess([
    { provider: WORKFLOW_PLUGIN_ID, kind: 'run', id: runId },
    { provider: WORKFLOW_PLUGIN_ID, kind: 'runs', id: 'all' },
  ], tick, conversationId, delegation)
}

export function canReadRun(host: AccessHost, runId: string, conversationId?: number): boolean {
  try { assertRunAccess(host, runId, 'read', conversationId); return true }
  catch (error) {
    if (error instanceof HelmxError && error.code === 'resource_forbidden') return false
    throw error
  }
}

// An explicit resume must retain both callers' restrictions across the next restart.
export function resumeDelegation(previous: ResourceDelegation, current: ResourceDelegation): ResourceDelegation {
  if ((previous.principal && current.principal && previous.principal !== current.principal) ||
      (previous.allowActions && current.allowActions && previous.conversationId !== current.conversationId)) {
    throw new HelmxError('resource_forbidden', '原运行与续跑委托范围冲突', 403)
  }
  const allowed = current.allowActions && new Set(current.allowActions)
  const allowActions = previous.allowActions?.filter(id => !allowed || allowed.has(id)) ?? current.allowActions
  return {
    subjects: [...new Set([...previous.subjects, ...current.subjects])],
    allowActions,
    conversationId: previous.allowActions ? previous.conversationId : current.conversationId ?? previous.conversationId,
    principal: previous.principal ?? current.principal,
    query: previous.query || current.query,
  }
}
