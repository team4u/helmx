/**
 * Generic `core:*` action registrar driven by `CoreOperationSpec[]`.
 *
 * Filters out operations where `spec.action === false`, preserves declared operation order, binds
 * `core:<domain>` ownership and `spec.action.inputSchema ?? spec.inputSchema`, and enforces compile-time
 * mapped-type exhaustiveness over handler-backed operation keys. Kernel handlers are wrapped so returned
 * DTOs are normalized to strict JSON (undefined keys omitted) before the registry clones them. Delegated
 * operations (`spec.delegate`, plugin-owned policy) register their original `core:*` identity / schemas / CLI
 * metadata without any kernel handler: execution is delegated to the plugin action by the action registry,
 * which also gates the identity on the delegate plugin's lifecycle.
 */
import type {
  CoreHandlerOperationKey,
  CoreOperationActionSpec,
  CoreOperationSpec,
  PluginActionContext,
} from '@helmx/protocol'
import { toStrictJsonValue, type CoreActionRegistrar } from './shared.js'

export type CoreActionOperationHandlerFn<TIn = Record<string, unknown>, TOut = unknown> = (
  input: TIn,
  context: PluginActionContext,
) => Promise<TOut> | TOut

/** Kernel handlers are required only for handler-backed operations; delegated ones need none. */
export type CoreActionOperationHandlers<TOps extends readonly CoreOperationSpec[]> = {
  readonly [K in CoreHandlerOperationKey<TOps>]: CoreActionOperationHandlerFn
}

function isActionableSpec(
  spec: CoreOperationSpec,
): spec is CoreOperationSpec & { readonly action: CoreOperationActionSpec } {
  return spec.action !== false
}

/** Register all actionable `CoreOperationSpec` entries onto `pluginHost` via `registerCoreAction`. */
export function registerCoreActionsFromOperations<const TOps extends readonly CoreOperationSpec[]>(
  pluginHost: CoreActionRegistrar,
  operations: TOps,
  handlers: CoreActionOperationHandlers<TOps>,
): void {
  const handlerRecord = handlers as Record<string, CoreActionOperationHandlerFn | undefined>
  for (const spec of operations) {
    if (!isActionableSpec(spec)) continue
    const actionSpec = spec.action
    const metadata = {
      id: spec.id,
      description: spec.description,
      exposeToPrompt: actionSpec.exposeToPrompt ?? false,
      ...(actionSpec.idempotent !== undefined ? { idempotent: actionSpec.idempotent } : {}),
      ...(actionSpec.scope !== undefined ? { scope: actionSpec.scope } : {}),
      ...(actionSpec.visibility !== undefined ? { visibility: actionSpec.visibility } : {}),
      cli: {
        command: [...spec.cli.command],
        ...(spec.cli.jsonFileFields !== undefined ? { jsonFileFields: [...spec.cli.jsonFileFields] } : {}),
      },
      inputSchema: actionSpec.inputSchema ?? spec.inputSchema,
      outputSchema: spec.outputSchema,
    }
    if (spec.delegate !== undefined) {
      pluginHost.registerCoreAction(`core:${spec.domain}`, metadata, { delegate: spec.delegate })
      continue
    }
    const handler = handlerRecord[spec.key]
    if (handler === undefined) {
      throw new Error(`Missing core action handler for operation ${spec.key}`)
    }
    // The registry validates `input` against `inputSchema` before invoking the handler.
    pluginHost.registerCoreAction(`core:${spec.domain}`, {
      ...metadata,
      handler: async (input: unknown, context: PluginActionContext): Promise<unknown> =>
        toStrictJsonValue(await handler(input as Record<string, unknown>, context)),
    })
  }
}
