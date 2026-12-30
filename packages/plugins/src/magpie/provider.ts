/**
 * Magpie gateway -> pi-ai dynamic catalog `Provider`.
 * Enforces snapshot isolation (`sameGateway` + `servedByRoot`) and honest network failure reporting.
 */
import { errorMessageOf } from '@helmx/protocol'
import {
  isModelType, stream as compatStream, streamSimple as compatStreamSimple,
  type AuthCheck, type AuthResult, type Context, type Provider,
  type ProviderStreamOptions, type RefreshModelsContext,
} from '@earendil-works/pi-ai/compat'
import { baseUrlFor, servedByRoot, toPiModels, type MagpieModelEntry, type PiMagpieModel } from './catalog.js'
import { fetchCatalog, gatewayGuard, isLoopbackConnectionError } from './gateway.js'
import { MAGPIE_PROVIDER_ID, MAGPIE_ROOT_ENV, sameGateway, type MagpieGatewayRef } from './contracts.js'

interface MagpieCatalogChange { gateway: MagpieGatewayRef; ok: boolean; idle?: boolean; modelCount: number; error?: string }

interface MagpieProviderOptions {
  gateway(): MagpieGatewayRef
  checkRefresh(): void
  fetchImpl: typeof fetch
  onCatalogChange?(change: MagpieCatalogChange): void
}

interface MagpieProviderHandle {
  provider: Provider
  models(): readonly PiMagpieModel[]
  synced(snapshot?: MagpieGatewayRef): boolean
  lastIdleError(): { root: string; error: string } | undefined
  primePrefetchedCatalog(gateway: MagpieGatewayRef, entries: MagpieModelEntry[]): void
}

function requestParams(
  model: Parameters<Provider['stream']>[0],
  context: Parameters<Provider['stream']>[1],
  options: ProviderStreamOptions | undefined,
  fallback: MagpieGatewayRef,
): { model: PiMagpieModel; context: Context; options: ProviderStreamOptions } {
  const envRoot = options?.env?.[MAGPIE_ROOT_ENV]
  const root = (typeof envRoot === 'string' && envRoot.trim() !== '' ? envRoot : fallback.root).trim()
  const wide = model as PiMagpieModel
  const baseUrl = wide.api === 'anthropic-messages' ? root : baseUrlFor(root, 'v1')
  return {
    model: wide.baseUrl === baseUrl ? wide : { ...wide, baseUrl },
    context: context as unknown as Context,
    options: { ...options, apiKey: options?.apiKey ?? fallback.token } as unknown as ProviderStreamOptions,
  }
}

export function createMagpieProvider({ gateway, fetchImpl, checkRefresh, onCatalogChange }: MagpieProviderOptions): MagpieProviderHandle {
  let models: PiMagpieModel[] = []
  let syncedGateway: MagpieGatewayRef | undefined
  let lastIdleProbeError: { root: string; error: string } | undefined
  let prefetchedCatalog: { gateway: MagpieGatewayRef; entries: MagpieModelEntry[] } | undefined

  const { isCurrentGateway, assertCurrentGateway } = gatewayGuard(gateway)

  const provider: Provider = {
    id: MAGPIE_PROVIDER_ID,
    name: 'Magpie',
    get baseUrl(): string { return baseUrlFor(gateway().root, 'v1') },
    auth: {
      apiKey: {
        name: 'Magpie gateway',
        check: async (): Promise<AuthCheck> => ({ type: 'api_key', source: 'magpie gateway (loopback default or configured)' }),
        resolve: async ({ signal }): Promise<AuthResult> => {
          signal.throwIfAborted()
          // Freeze root + token from the same gateway snapshot so stream never pairs old key with new root.
          const gw = gateway()
          return {
            auth: { apiKey: gw.token },
            env: { [MAGPIE_ROOT_ENV]: gw.root },
            source: gw.configuredRoot ? 'configured magpie gateway' : 'default loopback gateway',
          }
        },
      },
    },
    getModels: () => models.filter((m) => isModelType(m, 'chat') && servedByRoot(m, gateway().root)),
    getAllModels: () => models.filter((m) => servedByRoot(m, gateway().root)),
    async refreshModels(context: RefreshModelsContext): Promise<void> {
      const gw = gateway()
      if (context.allowNetwork) checkRefresh()
      if (context.stored) {
        const restored = (context.stored.models as readonly PiMagpieModel[]).filter(
          (m) => m?.provider === MAGPIE_PROVIDER_ID && isModelType(m, 'chat') && servedByRoot(m, gw.root),
        )
        if (!(await context.publish({ update: () => { if (isCurrentGateway(gw)) models = [...restored] } }))) return
      } else if (models.length > 0) {
        if (!(await context.publish({ update: () => { if (isCurrentGateway(gw)) models = [] } }))) return
      }
      if (!context.allowNetwork || context.signal.aborted) return

      checkRefresh()
      let entries: MagpieModelEntry[]
      const primed = prefetchedCatalog
      prefetchedCatalog = undefined
      try {
        entries = primed !== undefined && sameGateway(primed.gateway, gw)
          ? primed.entries
          : await fetchCatalog(gw.root, gw.token, context.signal, fetchImpl)
      } catch (error) {
        checkRefresh()
        assertCurrentGateway(gw)
        const message = errorMessageOf(error)
        const cachedCount = models.filter((m) => servedByRoot(m, gw.root)).length
        if (!gw.configuredRoot && isLoopbackConnectionError(error)) {
          lastIdleProbeError = { root: gw.root, error: message }
          onCatalogChange?.({ gateway: gw, ok: false, idle: true, modelCount: cachedCount, error: message })
          return
        }
        lastIdleProbeError = undefined
        onCatalogChange?.({ gateway: gw, ok: false, modelCount: cachedCount, error: message })
        throw error
      }
      if (context.signal.aborted) return
      checkRefresh()
      const next = toPiModels(entries, gw.root)
      assertCurrentGateway(gw)
      const published = await context.publish({
        persist: { models: next, checkedAt: Date.now() },
        update: () => {
          checkRefresh()
          if (!isCurrentGateway(gw)) return
          models = next
          syncedGateway = gw
          lastIdleProbeError = undefined
        },
      })
      if (!published) return
      checkRefresh()
      assertCurrentGateway(gw)
      onCatalogChange?.({ gateway: gw, ok: true, modelCount: next.length })
    },
    stream: (model, context, streamOptions) => {
      const p = requestParams(model, context, streamOptions as ProviderStreamOptions | undefined, gateway())
      return compatStream(p.model, p.context, p.options)
    },
    streamSimple: (model, context, streamOptions) => {
      const p = requestParams(model, context, streamOptions as ProviderStreamOptions | undefined, gateway())
      return compatStreamSimple(p.model, p.context, p.options)
    },
  }

  return {
    provider,
    models: () => models.filter((m) => servedByRoot(m, gateway().root)),
    synced: (snapshot) => syncedGateway !== undefined && sameGateway(syncedGateway, snapshot ?? gateway()),
    lastIdleError: () => lastIdleProbeError,
    primePrefetchedCatalog(gwSnapshot, entries) { prefetchedCatalog = { gateway: gwSnapshot, entries } },
  }
}
