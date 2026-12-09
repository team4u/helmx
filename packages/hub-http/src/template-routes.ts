/**
 * Global prompt template domain routes: `/api/templates*` executing the kernel `core:templates` commands
 * (the same execution behind `core:templates.*` actions) via `createCoreOperationRouter`.
 */
import { TEMPLATE_CORE_OPERATIONS } from '@helmx/protocol'
import { createTemplateCommands, type TemplateCommandsDeps } from '@helmx/kernel'
import { bindCoreOperationCommands, createCoreOperationRouter } from './core-operation-router.js'
import type { JsonRedactor } from './http-utils.js'
import { dispatchOrNotFound, type RouteContext } from './route-context.js'

export type TemplateRoutesTarget = TemplateCommandsDeps

const dispatchTemplateRoutes = createCoreOperationRouter(
  TEMPLATE_CORE_OPERATIONS,
  (kernel: TemplateCommandsDeps) => bindCoreOperationCommands(createTemplateCommands(kernel)),
)

export async function handleTemplatesDomain(
  ctx: RouteContext,
  kernel: TemplateCommandsDeps,
  redactor: JsonRedactor | undefined,
): Promise<Response> {
  return dispatchOrNotFound(dispatchTemplateRoutes, kernel, ctx, redactor)
}
