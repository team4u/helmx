/**
 * Global prompt template domain routes: `/api/templates*` driven by `TEMPLATE_CORE_OPERATIONS`
 * via `createCoreOperationRouter`.
 */
import { HelmxError, TEMPLATE_CORE_OPERATIONS } from '@helmx/protocol'
import type { TemplateStorePort } from '../platform-ports.js'
import type { ModelRegistry } from '../runtime/model-registry.js'
import { createCoreOperationRouter } from './core-operation-router.js'
import { errorResponse, type JsonRedactor } from './http-utils.js'
import type { RouteContext } from './route-context.js'

export interface TemplateRoutesTarget {
  readonly templates?: Pick<TemplateStorePort, 'list' | 'save' | 'delete'>
  readonly models?: Partial<Pick<ModelRegistry, 'assertModelEnabled'>>
}

function requireTemplatesService(
  kernel: TemplateRoutesTarget,
): Pick<TemplateStorePort, 'list' | 'save' | 'delete'> {
  if (kernel.templates === undefined) {
    throw new HelmxError('not_supported', 'template service is not configured on this host', 501)
  }
  return kernel.templates
}

function dispatchTemplateRoutes(
  kernel: TemplateRoutesTarget,
): (ctx: RouteContext, redactor: JsonRedactor | undefined) => Promise<Response | undefined> {
  return createCoreOperationRouter(TEMPLATE_CORE_OPERATIONS, {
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
  })
}

export async function handleTemplatesDomain(
  ctx: RouteContext,
  kernel: TemplateRoutesTarget,
  redactor: JsonRedactor | undefined,
): Promise<Response> {
  const matched = await dispatchTemplateRoutes(kernel)(ctx, redactor)
  if (matched !== undefined) return matched
  return errorResponse(redactor, 404, 'not_found', 'route not found')
}
