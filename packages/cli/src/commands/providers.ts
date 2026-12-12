/**
 * Model provider gateway and server-side credential commands: providers list/set, credentials list/set/delete.
 * Driven by `@helmx/protocol` `PROVIDER_CORE_OPERATIONS` and `CREDENTIAL_CORE_OPERATIONS` via `commandsFromOperations`.
 */
import { CREDENTIAL_CORE_OPERATIONS, PROVIDER_CORE_OPERATIONS } from '@helmx/protocol'
import { flagValue } from '../args.js'
import { CliError } from '../errors.js'
import { commandsFromOperations } from './from-operations.js'
import type { CommandSpec } from './shared.js'
import { requireJsonInput, resolveSecretValue } from './shared.js'

const PROVIDER_AND_CREDENTIAL_OPERATIONS = [...PROVIDER_CORE_OPERATIONS, ...CREDENTIAL_CORE_OPERATIONS] as const

export function providersCommands(): CommandSpec[] {
  return commandsFromOperations(PROVIDER_AND_CREDENTIAL_OPERATIONS, {
    description: {
      'providers.set':
        'Replace the full model provider list (PUT /api/providers; complete array, must not contain secrets)',
      'credentials.set':
        'Set a server-side credential (PUT /api/credentials/:id; write-only, plaintext cannot be read back)',
    },
    extraFlags: {
      'providers.set': [{ name: 'input', type: 'json', required: true, help: 'ProviderConfig[] JSON array' }],
      'credentials.set': [
        {
          name: 'value',
          type: 'string',
          required: false,
          help: 'secret value (prompts masked in a TTY or reads from stdin when omitted)',
        },
      ],
    },
    skipSchemaValidation: new Set(['providers.set', 'credentials.set']),
    validateInput: {
      'providers.set': (_input, ctx) => {
        const input = requireJsonInput(ctx.flags)
        if (!Array.isArray(input)) {
          throw new CliError('--input must be a complete JSON array (ProviderConfig[])', 'invalid_flag_value')
        }
        return { providers: input }
      },
      'credentials.set': async (input, ctx) => ({
        id: input['id'],
        value: await resolveSecretValue(ctx, flagValue<string>(ctx.flags, 'value'), {
          flagName: 'value',
          prompt: `Credential value for ${String(input['id'])}: `,
          missingCode: 'missing_required_flag',
        }),
      }),
    },
  })
}
