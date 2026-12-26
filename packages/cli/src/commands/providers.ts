/**
 * Model provider gateway and server-side credential commands: providers list/set, credentials list/set/delete.
 * Driven by `@helmx/protocol` `PROVIDER_CORE_OPERATIONS` and `CREDENTIAL_CORE_OPERATIONS` via `commandsFromOperations`.
 */
import { flagValue } from '../args.js'
import { CliError } from '../errors.js'
import type { OperationCommands } from './from-operations.js'
import { requireJsonInput, resolveSecretValue } from './shared.js'

export const providers = {
  'providers.set': {
    description: 'Replace the full model provider list (PUT /api/providers; complete array, must not contain secrets)',
    extraFlags: [{ name: 'input', type: 'json', required: true, help: 'ProviderConfig[] JSON array' }],
    skipSchemaValidation: true,
    validateInput: (_input, ctx) => {
      const input = requireJsonInput(ctx.flags)
      if (!Array.isArray(input)) {
        throw new CliError('--input must be a complete JSON array (ProviderConfig[])', 'invalid_flag_value')
      }
      return { providers: input }
    },
  },
  'credentials.set': {
    description: 'Set a server-side credential (PUT /api/credentials/:id; write-only, plaintext cannot be read back)',
    extraFlags: [
      {
        name: 'value',
        type: 'string',
        required: false,
        help: 'secret value (prompts masked in a TTY or reads from stdin when omitted)',
      },
    ],
    skipSchemaValidation: true,
    validateInput: async (input, ctx) => ({
      id: input['id'],
      value: await resolveSecretValue(ctx, flagValue<string>(ctx.flags, 'value'), {
        flagName: 'value',
        prompt: `Credential value for ${String(input['id'])}: `,
        missingCode: 'missing_required_flag',
      }),
    }),
  },
} satisfies OperationCommands
