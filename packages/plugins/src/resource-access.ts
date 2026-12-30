import { HelmxError, type PluginActionContext, type ResourceRef, type ResourceTick } from '@helmx/protocol'

/** Suppress only an individual policy denial when filtering a collection. */
export function canAccess(check: () => void): boolean {
  try { check(); return true }
  catch (error) {
    if (error instanceof HelmxError && error.code === 'resource_forbidden') return false
    throw error
  }
}

/** Use a fixed target for singleton resources. Instance selectors belong to the provider. */
export function fixedResource(provider: string, kind: string, tick: ResourceTick, id = 'all') {
  return { kind, tick, resolve: () => [{ provider, kind, id }] }
}

export function actionResource<T>(provider: string, kind: string, tick: ResourceTick,
  identify: (input: T, context: PluginActionContext) => string, parents: readonly ResourceRef[] = []) {
  return { kind, tick, resolve: (input: T, context: PluginActionContext) => [
    { provider, kind, id: identify(input, context) }, ...parents,
  ] }
}
