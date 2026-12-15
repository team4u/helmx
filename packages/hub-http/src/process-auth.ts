/**
 * Centralized process-token HTTP authorization guard (`authKind === 'process'`).
 * Enforces `CoreOperationProcessAuth` policies, scoped (`hxr~`) `allowActions` whitelists,
 * and conversation-scoped Plan Mode guards (`CONVERSATION_ACTION_GUARD_CAPABILITY_ID`).
 */
import { HelmxError, type CoreOperationProcessAuth, type ProcessTokenScope } from '@helmx/protocol'
import { isPermanentlyForbiddenScopedAction } from '@helmx/kernel'
import type { RouteContext } from './http-utils.js'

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

export function isScopedProcessToken(
  scope: ProcessTokenScope | undefined,
): scope is ProcessTokenScope & { readonly allowActions: readonly string[] } {
  return scope?.allowActions !== undefined
}

export function isActionAllowedByProcessScope(
  scope: ProcessTokenScope | undefined,
  pluginId: string,
  actionId: string,
): boolean {
  if (!isScopedProcessToken(scope)) return true
  if (isPermanentlyForbiddenScopedAction(pluginId, actionId)) return false
  return scope.allowActions.includes(`${pluginId}.${actionId}`)
}

export function assertScopedProcessActionAllowed(
  ctx: Pick<RouteContext, 'authKind' | 'processScope'>,
  pluginId: string,
  actionId: string,
): void {
  if ((ctx.authKind ?? 'user') !== 'process' || !isScopedProcessToken(ctx.processScope)) return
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

function assertProcessPolicyNotForbidden(policy: CoreOperationProcessAuth, action: ProcessAuthActionMeta): void {
  if (policy === 'forbid') {
    throw new HelmxError(
      'forbidden',
      `Operation ${action.pluginId}.${action.actionId} is not allowed with process credentials`,
      403,
      { pluginId: action.pluginId, actionId: action.actionId, authKind: 'process' },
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
  assertProcessPolicyNotForbidden(policy, action)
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
  assertProcessPolicyNotForbidden(policy, action)
}
