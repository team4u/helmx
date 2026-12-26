import {
  CONVERSATION_ACTION_GUARD_CAPABILITY_ID, HelmxError,
  type ConversationActionGuardCapability, type HelmxPluginContext, type ModelCatalog,
} from '@helmx/protocol'
import { resolveCatalogExecutionMode } from './shared-helpers.js'

export function registerReadOnlyGuard(ctx: HelmxPluginContext, reason: (id: number) => string | undefined) {
  ctx.provide<ConversationActionGuardCapability>(CONVERSATION_ACTION_GUARD_CAPABILITY_ID, {
    assertActionAllowed({ conversationId, pluginId, actionId, idempotent, surface }) {
      if ((surface !== 'run_action' && surface !== 'plugin') || idempotent === true) return
      const constraint = reason(conversationId)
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

/** Resolve the profile lazily, only when the catalog is available and the conversation has no override. */
export async function agentTurnModel(
  host: { listModels?(): Promise<ModelCatalog> }, model: string | undefined,
  profileModel: () => Promise<string | undefined>, checkAborted?: () => void,
): Promise<string | undefined> {
  if (typeof host.listModels !== 'function') return
  let catalog: ModelCatalog | undefined
  try { catalog = await host.listModels() } catch (err) { if (!isUnsupportedOperation(err)) throw err }
  checkAborted?.()
  if (catalog === undefined) return
  const ref = model?.trim() || (await profileModel())?.trim() || catalog.defaultModel?.trim()
  if (ref && resolveCatalogExecutionMode(catalog, ref) === 'agent_turn') return ref
}
