/**
 * Global prompt template domain routes: `/api/templates*` driven by `TEMPLATE_CORE_OPERATIONS`
 * via `createCoreOperationRouter`.
 */
import { TEMPLATE_CORE_OPERATIONS } from '@helmx/protocol'
import { type TemplateStorePort, type ModelRegistry } from '@helmx/kernel'
import { createCoreOperationRouter } from './core-operation-router.js'
import type { JsonRedactor } from './http-utils.js'
import { assertPort, dispatchOrNotFound, type RouteContext } from './route-context.js'

export interface TemplateRoutesTarget {
  readonly templates?: Pick<TemplateStorePort, 'list' | 'save' | 'delete'>
  readonly models?: Partial<Pick<ModelRegistry, 'assertModelEnabled'>>
}

function requireTemplatesService(
  kernel: TemplateRoutesTarget,
): Pick<TemplateStorePort, 'list' | 'save' | 'delete'> {
  assertPort(kernel.templates, 'template service is not configured on this host', 'not_supported')
  return kernel.templates
}

const dispatchTemplateRoutes = createCoreOperationRouter(TEMPLATE_CORE_OPERATIONS, (kernel: TemplateRoutesTarget) => ({
    'templates.list': () => requireTemplatesService(kernel).list(),

    'templates.save': (input, ctx) =>
      requireTemplatesService(kernel).save(input.id as string, ctx.body, {
        assertModelEnabled: kernel.models?.assertModelEnabled
          ? (providerId, modelId) => kernel.models!.assertModelEnabled!(providerId, modelId)
          : undefined,
      }),

    'templates.delete': async (input) => {
      await requireTemplatesService(kernel).delete(input.id as string)
      return { ok: true }
    },
  }))

export async function handleTemplatesDomain(
  ctx: RouteContext,
  kernel: TemplateRoutesTarget,
  redactor: JsonRedactor | undefined,
): Promise<Response> {
  return dispatchOrNotFound(dispatchTemplateRoutes, kernel, ctx, redactor)
}
