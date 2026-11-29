/**
 * Protocol-derived flags with CLI-only overrides for composite `customHandlers`.
 *
 * Why: generated commands already stay in lockstep with `CoreOperationSpec` through
 * `commandsFromOperations` (`extraFlags` / `flagHelp`). Composite handlers that interleave schema flags
 * with CLI-local options (e.g. `nodes upgrade` adding `--check`/`--current`) used to re-implement that
 * lookup by hand in three divergent styles, one of which silently fabricated a flag from a hand-typed
 * `{ name, type }` fallback whenever the protocol stopped exposing it. This module is the single lookup:
 * a flag the protocol does not expose is a command-table defect (`command_table_conflict`, the same code
 * the table checks in `commands/index.ts` use), never a guess. Flags that are CLI-only by design
 * (e.g. `plugins config --input`, whose `values -> input` alias collides with the reserved `--input`
 * name) are declared as plain local `FlagSpec` at the call site.
 */
import type { CoreOperationSpec } from '@helmx/protocol'
import type { FlagSpec } from '../args.js'
import { CliError } from '../errors.js'
import { schemaFlagsForOperation } from './from-operations.js'

/** CLI-local adjustment applied on top of a protocol-derived flag; `undefined` keeps the schema value. */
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

function requireSchemaFlag(spec: CoreOperationSpec, name: string): FlagSpec {
  const flag = schemaFlagsForOperation(spec).find((f) => f.name === name)
  if (flag === undefined) throw missingSchemaFlagError(spec, name)
  return flag
}

/**
 * The protocol-derived flag `--name` of `spec` with CLI-only `help` / `required` overrides.
 * Name, type and required-ness come from the protocol (`inputSchema` + `cli.flagAliases`), so a schema
 * change flows to the CLI instead of drifting against a hand-typed copy.
 */
export function schemaFlag(spec: CoreOperationSpec, name: string, overrides: SchemaFlagOverrides = {}): FlagSpec {
  const base = requireSchemaFlag(spec, name)
  return {
    ...base,
    ...(overrides.help !== undefined ? { help: overrides.help } : {}),
    ...(overrides.required !== undefined ? { required: overrides.required } : {}),
  }
}

/**
 * All protocol-derived flags of `spec` in schema order, with `help` replaced for the named flags
 * (unlisted flags keep their schema help). A name matching no derived flag is a command-table defect.
 */
export function schemaFlagsWithHelp(spec: CoreOperationSpec, help: Readonly<Record<string, string>>): FlagSpec[] {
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
