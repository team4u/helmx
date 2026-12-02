/**
 * Centralized process-token HTTP authorization guard (`authKind === 'process'`).
 *
 * Enforces `CoreOperationProcessAuth` policies consistently across `createCoreOperationRouter`,
 * non-declarative HTTP write endpoints (`POST /api/env/exec`, `POST /api/nodes/:id/forward`),
 * and `POST /api/actions/core:*` invocations:
 * - `'allow'` / `'guarded'`: permitted here (`'guarded'` routes enforce `expectedOwnership: 'helmx'` in service layer);
 * - `'forbid'`: unconditionally rejected with `403 forbidden` for all process tokens;
 * - `'local-human-governance'`: permitted only when the Bearer token carries an HMAC-verified
 *   `processScope` bound to `nodeId === 'local'` and a live, non-deleted, top-level, human-owned
 *   local conversation whose active `CONVERSATION_ACTION_GUARD_CAPABILITY_ID` providers permit the action.
 */
import {
  HelmxError,
  type ConversationSummary,
  type CoreOperationProcessAuth,
  type ProcessTokenScope,
} from '@helmx/protocol'
import type { RouteContext } from './route-context.js'

export interface ProcessAuthActionMeta {
  readonly pluginId: string
  readonly actionId: string
  readonly idempotent?: boolean
}

export interface ProcessAuthKernelPort {
  readonly conversations: {
    getConversation?: (id: number) => ConversationSummary
    getConversationDetail: (
      id: number,
      opts?: { limit?: number },
    ) => Promise<ConversationSummary>
  }
  readonly plugins?: {
    assertConversationActionGuard?: (input: {
      conversationId: number
      pluginId: string
      actionId: string
      idempotent: boolean
      surface: 'run_action' | 'plugin'
    }) => void
  }
}

export async function assertProcessAuth(
  ctx: Pick<RouteContext, 'authKind' | 'processScope'>,
  kernel: ProcessAuthKernelPort,
  policy: CoreOperationProcessAuth,
  action: ProcessAuthActionMeta,
): Promise<void> {
  if ((ctx.authKind ?? 'user') !== 'process') return
  if (policy === 'allow' || policy === 'guarded') return

  const actionLabel = `${action.pluginId}.${action.actionId}`
  if (policy === 'forbid') {
    throw new HelmxError(
      'forbidden',
      `Operation ${actionLabel} is not allowed with process credentials`,
      403,
      { pluginId: action.pluginId, actionId: action.actionId, authKind: 'process' },
    )
  }

  const scope: ProcessTokenScope | undefined = ctx.processScope
  if (scope === undefined || scope.nodeId !== 'local' || scope.conversationId === undefined) {
    throw new HelmxError(
      'forbidden',
      `Operation ${actionLabel} requires user credentials or a scoped local top-level human conversation process token`,
      403,
      {
        pluginId: action.pluginId,
        actionId: action.actionId,
        authKind: 'process',
        ...(scope !== undefined ? { nodeId: scope.nodeId } : {}),
      },
    )
  }

  let conversation: ConversationSummary
  try {
    conversation =
      typeof kernel.conversations.getConversation === 'function'
        ? kernel.conversations.getConversation(scope.conversationId)
        : await kernel.conversations.getConversationDetail(scope.conversationId, { limit: 1 })
  } catch (err) {
    if (err instanceof HelmxError && err.code === 'not_found') {
      throw new HelmxError(
        'forbidden',
        `Process token conversation #${scope.conversationId} does not exist or has been deleted`,
        403,
        {
          pluginId: action.pluginId,
          actionId: action.actionId,
          conversationId: scope.conversationId,
          authKind: 'process',
        },
      )
    }
    throw err
  }

  const ownedBy = conversation.ownedBy ?? 'human'
  const nodeId = conversation.nodeId ?? 'local'
  if (nodeId !== 'local' || conversation.parentConversationId !== undefined || ownedBy !== 'human') {
    throw new HelmxError(
      'forbidden',
      `Operation ${actionLabel} is forbidden for conversation #${conversation.id} (requires local top-level human-owned conversation; got node=${nodeId}, ownedBy=${ownedBy}${conversation.parentConversationId !== undefined ? ', child' : ''})`,
      403,
      {
        pluginId: action.pluginId,
        actionId: action.actionId,
        conversationId: conversation.id,
        nodeId,
        ownedBy,
        authKind: 'process',
      },
    )
  }

  kernel.plugins?.assertConversationActionGuard?.({
    conversationId: conversation.id,
    pluginId: action.pluginId,
    actionId: action.actionId,
    idempotent: action.idempotent === true,
    surface: 'run_action',
  })
}

/** Route-level convenience wrapper: uses host-wired `ctx.assertProcessAuth`, failing closed if absent. */
export async function assertProcessRequestAuth(
  ctx: Pick<RouteContext, 'authKind' | 'processScope' | 'assertProcessAuth'>,
  policy: CoreOperationProcessAuth,
  action: ProcessAuthActionMeta,
): Promise<void> {
  if ((ctx.authKind ?? 'user') !== 'process') return
  if (ctx.assertProcessAuth !== undefined) {
    await ctx.assertProcessAuth(policy, action)
    return
  }
  if (policy === 'forbid' || policy === 'local-human-governance') {
    throw new HelmxError(
      'forbidden',
      `Operation ${action.pluginId}.${action.actionId} is not allowed with process credentials`,
      403,
      { pluginId: action.pluginId, actionId: action.actionId, authKind: 'process' },
    )
  }
}
