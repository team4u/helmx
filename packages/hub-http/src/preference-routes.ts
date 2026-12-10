/**
 * UI preferences domain routes: `/api/preferences/ui` executing the kernel `core:preferences` commands
 * (the same execution behind `core:preferences.*` actions) via `createCoreOperationRouter`.
 */
import { PREFERENCE_CORE_OPERATIONS } from '@helmx/protocol'
import { createPreferenceCommands, type PreferenceCommandsDeps } from '@helmx/kernel'
import { bindCoreOperationCommands, createCoreOperationRouter } from './core-operation-router.js'
import type { JsonRedactor } from './http-utils.js'
import { dispatchOrNotFound, type RouteContext } from './route-context.js'

export type PreferenceRoutesTarget = PreferenceCommandsDeps

const dispatchPreferenceRoutes = createCoreOperationRouter(
  PREFERENCE_CORE_OPERATIONS,
  (kernel: PreferenceCommandsDeps) => bindCoreOperationCommands(createPreferenceCommands(kernel)),
)

export async function handlePreferencesDomain(
  ctx: RouteContext,
  kernel: PreferenceCommandsDeps,
  redactor: JsonRedactor | undefined,
): Promise<Response> {
  return dispatchOrNotFound(dispatchPreferenceRoutes, kernel, ctx, redactor)
}
