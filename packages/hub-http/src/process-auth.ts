/**
 * Centralized process-token HTTP authorization guard (`authKind === 'process'`).
 * Enforces `CoreOperationProcessAuth` policies, scoped (`hxr~`) `allowActions` whitelists,
 * and conversation-scoped Plan Mode guards (`CONVERSATION_ACTION_GUARD_CAPABILITY_ID`).
 */
import { HelmxError, type CoreOperationProcessAuth, type ProcessTokenScope } from '@helmx/protocol'
import { isPermanentlyForbiddenScopedAction, type PluginHost } from '@helmx/kernel'
import type { RouteContext } from './http-utils.js'

export interface ProcessAuthActionMeta {
  readonly pluginId: string
  readonly actionId: string
  readonly idempotent?: boolean
}

export interface ProcessAuthKernelPort {
  readonly plugins?: Partial<Pick<PluginHost, 'assertConversationActionGuard'>>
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
  if (ctx.authKind !== 'process' || !isScopedProcessToken(ctx.processScope)) return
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
  if (ctx.authKind !== 'process') return
  assertScopedProcessActionAllowed(ctx, action.pluginId, action.actionId)
  if (policy === 'forbid') {
    throw new HelmxError(
      'forbidden',
      `Operation ${action.pluginId}.${action.actionId} is not allowed with process credentials`,
      403,
      { pluginId: action.pluginId, actionId: action.actionId, authKind: 'process' },
    )
  }
  checkConversationGuard(ctx, kernel, action)
}

export function checkConversationGuard(
  ctx: Pick<RouteContext, 'authKind' | 'processScope'>, kernel: ProcessAuthKernelPort, action: ProcessAuthActionMeta,
): void {
  const conversationId = ctx.authKind === 'process' ? ctx.processScope?.conversationId : undefined
  if (conversationId === undefined) return
  kernel.plugins?.assertConversationActionGuard?.({
    conversationId, pluginId: action.pluginId, actionId: action.actionId,
    idempotent: action.idempotent === true, surface: 'run_action',
  })
}

export async function assertProcessRequestAuth(
  ctx: Pick<RouteContext, 'authKind' | 'processScope' | 'assertProcessAuth'>,
  policy: CoreOperationProcessAuth,
  action: ProcessAuthActionMeta,
): Promise<void> {
  if (ctx.authKind !== 'process') return
  return ctx.assertProcessAuth ? ctx.assertProcessAuth(policy, action) : assertProcessAuth(ctx, {}, policy, action)
}
