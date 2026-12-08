/**
 * Centralized process-token HTTP authorization guard (`authKind === 'process'`).
 *
 * Enforces `CoreOperationProcessAuth` policies and conversation-scoped Plan Mode guards
 * (`CONVERSATION_ACTION_GUARD_CAPABILITY_ID`) consistently across `createCoreOperationRouter`,
 * non-declarative HTTP write endpoints (`POST /api/env/exec`, `POST /api/nodes/:id/forward`,
 * `POST /api/conversations/:id/artifacts`, `POST /api/hub-update/apply`), and `POST /api/actions/*`:
 * - `'allow'` (default): permitted for any valid process token; when the token carries a
 *   `processScope.conversationId`, active `CONVERSATION_ACTION_GUARD_CAPABILITY_ID` providers
 *   (e.g. Plan Mode) still gate non-idempotent mutations;
 * - `'forbid'`: unconditionally rejected with `403 forbidden` for all process tokens.
 */
import {
  HelmxError,
  type CoreOperationProcessAuth,
  type ProcessTokenScope,
} from '@helmx/protocol'
import { isPermanentlyForbiddenScopedAction } from '@helmx/kernel'
import type { RouteContext } from './route-context.js'

export interface ProcessAuthActionMeta {
  readonly pluginId: string
  readonly actionId: string
  readonly idempotent?: boolean
}

export interface ProcessAuthKernelPort {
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

/** Whether a verified process token carries a restricted `allowActions` whitelist (`hxr~` token). */
export function isScopedProcessToken(
  scope: ProcessTokenScope | undefined,
): scope is ProcessTokenScope & { readonly allowActions: readonly string[] } {
  return scope?.allowActions !== undefined
}

/** Whether `(pluginId, actionId)` is permitted by a process token's `allowActions` whitelist (always true for unscoped tokens). */
export function isActionAllowedByProcessScope(
  scope: ProcessTokenScope | undefined,
  pluginId: string,
  actionId: string,
): boolean {
  if (!isScopedProcessToken(scope)) return true
  if (isPermanentlyForbiddenScopedAction(pluginId, actionId)) return false
  return scope.allowActions.includes(`${pluginId}.${actionId}`)
}

/** Throw `403 process_token_action_forbidden` when a scoped (`hxr~`) process token lacks permission for `(pluginId, actionId)`. */
export function assertScopedProcessActionAllowed(
  ctx: Pick<RouteContext, 'authKind' | 'processScope'>,
  pluginId: string,
  actionId: string,
): void {
  if ((ctx.authKind ?? 'user') !== 'process') return
  if (!isScopedProcessToken(ctx.processScope)) return
  if (!isActionAllowedByProcessScope(ctx.processScope, pluginId, actionId)) {
    throw new HelmxError(
      'process_token_action_forbidden',
      `Scoped process token is not permitted to invoke ${pluginId}.${actionId}`,
      403,
      {
        pluginId,
        actionId,
        ...(ctx.processScope.principal !== undefined ? { principal: ctx.processScope.principal } : {}),
      },
    )
  }
}

export async function assertProcessAuth(
  ctx: Pick<RouteContext, 'authKind' | 'processScope'>,
  kernel: ProcessAuthKernelPort,
  policy: CoreOperationProcessAuth,
  action: ProcessAuthActionMeta,
): Promise<void> {
  if ((ctx.authKind ?? 'user') !== 'process') return

  assertScopedProcessActionAllowed(ctx, action.pluginId, action.actionId)

  const actionLabel = `${action.pluginId}.${action.actionId}`
  if (policy === 'forbid') {
    throw new HelmxError(
      'forbidden',
      `Operation ${actionLabel} is not allowed with process credentials`,
      403,
      { pluginId: action.pluginId, actionId: action.actionId, authKind: 'process' },
    )
  }

  const conversationId = ctx.processScope?.conversationId
  if (conversationId !== undefined) {
    kernel.plugins?.assertConversationActionGuard?.({
      conversationId,
      pluginId: action.pluginId,
      actionId: action.actionId,
      idempotent: action.idempotent === true,
      surface: 'run_action',
    })
  }
}

/** Route-level convenience wrapper: uses host-wired `ctx.assertProcessAuth`, failing closed on `'forbid'` and scoped whitelists. */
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
  assertScopedProcessActionAllowed(ctx, action.pluginId, action.actionId)
  if (policy === 'forbid') {
    throw new HelmxError(
      'forbidden',
      `Operation ${action.pluginId}.${action.actionId} is not allowed with process credentials`,
      403,
      { pluginId: action.pluginId, actionId: action.actionId, authKind: 'process' },
    )
  }
}
