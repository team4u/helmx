/**
 * Model catalog domain routes driven by `MODEL_CORE_OPERATIONS`, `PROVIDER_CORE_OPERATIONS`,
 * and `CREDENTIAL_CORE_OPERATIONS` via `createCoreOperationRouter`:
 * /api/models (default/filter/refresh/providers/list) executing the kernel `core:models` commands (the same
 * execution behind `core:models.*` actions), plus HTTP-only /api/providers and /api/credentials
 * (only id/configured key, never plaintext). Hot-reloads the model catalog after providers/credentials
 * changes (persisting without reloading leaves hot config stale).
 */
import {
  CREDENTIAL_CORE_OPERATIONS,
  MODEL_CORE_OPERATIONS,
  PROVIDER_CORE_OPERATIONS,
  type ProviderConfig,
} from '@helmx/protocol'
import {
  createModelCommands,
  parseCredentialBody,
  parseProvidersBody,
  type ModelCommandsDeps,
  type ModelRegistry,
  type ProviderCatalogPort,
  type ProviderKeyStore,
} from '@helmx/kernel'
import { bindCoreOperationCommands, createCoreOperationRouter } from './core-operation-router.js'
import type { JsonRedactor } from './http-utils.js'
import { dispatchOrNotFound, type RouteContext } from './route-context.js'

export interface ModelRoutesTarget {
  readonly models: ModelCommandsDeps['models'] & Pick<ModelRegistry, 'reloadModels'>
  readonly stash: ModelCommandsDeps['stash']
  readonly providers: Pick<ProviderCatalogPort, 'list' | 'save'>
  readonly credentials: Pick<ProviderKeyStore, 'list' | 'set' | 'delete'>
}

// ---------------------------------------------------------------------------
// /api/models
// ---------------------------------------------------------------------------

const dispatchModelsRoutes = createCoreOperationRouter(MODEL_CORE_OPERATIONS, (kernel: ModelCommandsDeps) =>
  bindCoreOperationCommands(createModelCommands(kernel)))

export async function handleModelsDomain(
  ctx: RouteContext,
  kernel: Pick<ModelRoutesTarget, 'models' | 'stash'>,
  redactor: JsonRedactor | undefined,
): Promise<Response> {
  return dispatchOrNotFound(dispatchModelsRoutes, kernel, ctx, redactor)
}

// ---------------------------------------------------------------------------
// /api/providers
// ---------------------------------------------------------------------------

const dispatchProvidersRoutes = createCoreOperationRouter(PROVIDER_CORE_OPERATIONS, (kernel: Pick<ModelRoutesTarget, 'models' | 'providers'>) => ({
    'providers.list': () => kernel.providers.list(),

    'providers.set': {
      validate: (input) => ({ providers: parseProvidersBody(input) }),
      handle: async (input) => {
        const saved = await kernel.providers.save(input.providers as ProviderConfig[])
        await kernel.models.reloadModels()
        return saved
      },
    },
  }))

export async function handleProvidersDomain(
  ctx: RouteContext,
  kernel: Pick<ModelRoutesTarget, 'models' | 'providers'>,
  redactor: JsonRedactor | undefined,
): Promise<Response> {
  return dispatchOrNotFound(dispatchProvidersRoutes, kernel, ctx, redactor)
}

// ---------------------------------------------------------------------------
// /api/credentials
// ---------------------------------------------------------------------------

const dispatchCredentialsRoutes = createCoreOperationRouter(CREDENTIAL_CORE_OPERATIONS, (kernel: Pick<ModelRoutesTarget, 'models' | 'credentials'>) => ({
    'credentials.list': async () => {
      const ids = await kernel.credentials.list()
      return ids.map((id) => ({ id, configured: true }))
    },

    'credentials.set': {
      validate: (_input, ctx) => ({
        id: ctx.path.id as string,
        value: parseCredentialBody(ctx.body),
      }),
      handle: async (input) => {
        await kernel.credentials.set(input.id as string, input.value as string)
        await kernel.models.reloadModels()
        return { ok: true }
      },
    },

    'credentials.delete': async (input) => {
      await kernel.credentials.delete(input.id as string)
      await kernel.models.reloadModels()
      return { ok: true }
    },
  }))

export async function handleCredentialsDomain(
  ctx: RouteContext,
  kernel: Pick<ModelRoutesTarget, 'models' | 'credentials'>,
  redactor: JsonRedactor | undefined,
): Promise<Response> {
  return dispatchOrNotFound(dispatchCredentialsRoutes, kernel, ctx, redactor)
}
