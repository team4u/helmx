/**
 * Generic `core:*` action registrar driven by `CoreOperationSpec[]` and the per-domain command tables.
 *
 * Filters out operations where `spec.action === false`, preserves declared operation order, binds
 * `core:<domain>` ownership and `spec.action.inputSchema ?? spec.inputSchema`, and enforces compile-time
 * mapped-type exhaustiveness over handler-backed operation keys. Commands are wrapped so returned DTOs are
 * normalized to strict JSON (undefined keys omitted) before the registry clones them. Delegated operations
 * (`spec.delegate`, plugin-owned policy) register their original `core:*` identity / schemas / CLI metadata
 * without any kernel command: execution is delegated to the plugin action by the action registry, which also
 * gates the identity on the delegate plugin's lifecycle.
 */
import type {
  CoreHandlerOperationKey,
  CoreOperationActionSpec,
  CoreOperationSpec,
} from '@helmx/protocol'
import { actionCaller, type CoreOperationCaller } from './caller.js'
import { toStrictJsonValue, type CoreActionRegistrar } from './shared.js'

/**
 * One kernel execution of a handler-backed core operation, shared by the `core:*` action transport and the
 * HTTP core routes; `input` already satisfies the operation's action input schema (`conversationId`, optional
 * CAS `expectedStateSeq` and action controls included).
 */
export type CoreOperationCommand<TIn = Record<string, unknown>, TOut = unknown> = (
  input: TIn,
  caller: CoreOperationCaller,
) => Promise<TOut> | TOut

/** Commands are required only for handler-backed operations; delegated ones need none. */
export type CoreOperationCommands<TOps extends readonly CoreOperationSpec[]> = {
  readonly [K in CoreHandlerOperationKey<TOps>]: CoreOperationCommand
}

function isActionableSpec(
  spec: CoreOperationSpec,
): spec is CoreOperationSpec & { readonly action: CoreOperationActionSpec } {
  return spec.action !== false
}

/** Register every actionable `CoreOperationSpec` onto `pluginHost`, executing its command as the action caller. */
export function registerCoreActionsFromOperations<const TOps extends readonly CoreOperationSpec[]>(
  pluginHost: CoreActionRegistrar,
  operations: TOps,
  commands: CoreOperationCommands<TOps>,
): void {
  const commandRecord = commands as Record<string, CoreOperationCommand | undefined>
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
    const command = commandRecord[spec.key]
    if (command === undefined) {
      throw new Error(`Missing core action command for operation ${spec.key}`)
    }
    // The registry validates `input` against `inputSchema` before invoking the command.
    pluginHost.registerCoreAction(`core:${spec.domain}`, {
      ...metadata,
      handler: async (input: unknown, context): Promise<unknown> =>
        toStrictJsonValue(await command(input as Record<string, unknown>, actionCaller(context))),
    })
  }
}
