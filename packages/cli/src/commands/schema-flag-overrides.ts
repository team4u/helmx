/**
 * Protocol-derived flags with CLI-only overrides for composite `customHandlers`.
 *
 * Why: generated commands already stay in lockstep with `CoreOperationSpec` through
 * `commandsFromOperations` (`extraFlags` / `flagHelp`). Composite handlers that interleave schema flags
 * with CLI-local options (e.g. `nodes upgrade` adding `--check`/`--current`) use this single lookup:
 * a flag the protocol does not expose is a command-table defect (`command_table_conflict`), never a
 * hand-typed fallback. CLI-only flags (e.g. `plugins config --input`, whose `values -> input` alias
 * collides with the reserved `--input` name) stay declared locally at the call site.
 */
import type { CoreOperationSpec } from '@helmx/protocol'
import type { FlagSpec } from '../args.js'
import { CliError } from '../errors.js'
import { schemaFlagsForOperation } from './from-operations.js'

export interface SchemaFlagOverrides {
  readonly help?: string
  readonly required?: boolean
}

function missingSchemaFlagError(spec: CoreOperationSpec, name: string): CliError {
  return new CliError(
    `static command table internal error: core operation "${spec.key}" (helmx ${spec.cli.command.join(' ')}) does not expose flag --${name}; declare a CLI-local flag explicitly instead of a hand-typed fallback`,
    'command_table_conflict',
  )
}

export function schemaFlag(
  spec: CoreOperationSpec,
  name: string,
  overrides: SchemaFlagOverrides = {},
): FlagSpec {
  const base = schemaFlagsForOperation(spec).find((f) => f.name === name)
  if (base === undefined) throw missingSchemaFlagError(spec, name)
  return {
    ...base,
    ...(overrides.help !== undefined ? { help: overrides.help } : {}),
    ...(overrides.required !== undefined ? { required: overrides.required } : {}),
  }
}

export function schemaFlagsWithHelp(
  spec: CoreOperationSpec,
  help: Readonly<Record<string, string>>,
): FlagSpec[] {
  const overridden = new Set<string>()
  const flags = schemaFlagsForOperation(spec).map((flag) => {
    if (!Object.hasOwn(help, flag.name)) return flag
    overridden.add(flag.name)
    return { ...flag, help: help[flag.name] }
  })
  for (const name of Object.keys(help)) {
    if (!overridden.has(name)) throw missingSchemaFlagError(spec, name)
  }
  return flags
}
