/** Protocol-derived flags with CLI-only overrides for composite `customHandlers`. */
import type { CoreOperationSpec } from '@helmx/protocol'
import type { FlagSpec } from '../args.js'
import { CliError } from '../errors.js'
import { schemaFlagsForOperation } from './from-operations.js'

export interface SchemaFlagOverrides {
  readonly help?: string
  readonly required?: boolean
}

const missingSchemaFlagError = (spec: CoreOperationSpec, name: string): CliError =>
  new CliError(
    `static command table internal error: core operation "${spec.key}" (helmx ${spec.cli.command.join(' ')}) does not expose flag --${name}; declare a CLI-local flag explicitly instead of a hand-typed fallback`,
    'command_table_conflict',
  )

export function schemaFlag(spec: CoreOperationSpec, name: string, overrides: SchemaFlagOverrides = {}): FlagSpec {
  const base = schemaFlagsForOperation(spec).find((f) => f.name === name)
  if (!base) throw missingSchemaFlagError(spec, name)
  return { ...base, ...(overrides.help !== undefined ? { help: overrides.help } : {}), ...(overrides.required !== undefined ? { required: overrides.required } : {}) }
}
