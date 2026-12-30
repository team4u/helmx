import {
  CONVERSATION_ACTION_GUARD_CAPABILITY_ID, HelmxError, omitUndefined,
  type ConversationActionGuardCapability, type HelmxHostApi, type HelmxPluginContext, type ModelCatalog,
} from '@helmx/protocol'
import { normalizeThinkingLevel, resolveCatalogExecutionMode } from './shared-helpers.js'

// Only callers that have already stopped the previous turn may omit the atomic ask guard.
export async function switchChildModel(
  host: Pick<HelmxHostApi, 'updateConversationGuarded'>, id: number, model: string, effort: string | undefined,
  mode: 'live' | 'idle' | 'restarted',
) {
  const updated = await host.updateConversationGuarded(id, { model, ...(effort && { thinkingLevel: effort }) }, {
    expectedOwnership: 'helmx', ...(mode !== 'restarted' && { rejectIfPendingAsk: true }),
  })
  return omitUndefined({ model: updated.model, thinkingLevel: normalizeThinkingLevel(updated.thinkingLevel) })
}

export function registerReadOnlyGuard(ctx: HelmxPluginContext, reason: (id: number, call: Parameters<ConversationActionGuardCapability['assertActionAllowed']>[0]) => string | undefined) {
  ctx.provide<ConversationActionGuardCapability>(CONVERSATION_ACTION_GUARD_CAPABILITY_ID, {
    assertActionAllowed(call) {
      const { conversationId, pluginId, actionId, idempotent, surface } = call
      if ((surface !== 'run_action' && surface !== 'plugin') || idempotent === true) return
      const constraint = reason(conversationId, call)
      if (constraint) throw new HelmxError(
        'action_read_only_violation',
        `Cannot execute non-idempotent action '${pluginId}.${actionId}' via ${surface} while ${constraint}`,
        403, { conversationId, pluginId, actionId, surface },
      )
    },
  })
}

export const isUnsupportedOperation = (err: unknown): boolean =>
  err instanceof HelmxError && err.status === 501 && (err.code === 'unsupported' || err.code === 'not_supported')

export async function optionalModelCatalog(host: { listModels?(): Promise<ModelCatalog> }, checkAborted?: () => void) {
  if (typeof host.listModels !== 'function') return
  let catalog: ModelCatalog | undefined
  try { catalog = await host.listModels() } catch (err) { if (!isUnsupportedOperation(err)) throw err }
  checkAborted?.()
  return catalog
}

/** Resolve the profile lazily, only when the catalog is available and the conversation has no override. */
export async function agentTurnModel(
  host: { listModels?(): Promise<ModelCatalog> }, model: string | undefined,
  profileModel: () => Promise<string | undefined>, checkAborted?: () => void,
): Promise<string | undefined> {
  const catalog = await optionalModelCatalog(host, checkAborted)
  if (catalog === undefined) return
  const ref = model?.trim() || (await profileModel())?.trim() || catalog.defaultModel?.trim()
  if (ref && resolveCatalogExecutionMode(catalog, ref) === 'agent_turn') return ref
}
