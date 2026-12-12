/**
 * Raw HTTP escape hatch: api <method> <path> [--input <json>] [--field key=value].
 */
import { CliError } from '../errors.js'
import type { CommandContext, CommandSpec } from './shared.js'
import { assertNoExtraPositionals, parseKeyValues, printResult, repeatedValues, requirePositional } from './shared.js'

const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const

export function apiCommands(): CommandSpec[] {
  return [{
    path: ['api'],
    description: 'Raw HTTP request escape hatch (api <method> <path>; e.g. api GET /api/nodes)',
    flags: [
      { name: 'input', type: 'json', help: 'full request body JSON (can be combined with --field on objects; --field overrides matching keys)' },
      { name: 'field', type: 'string', repeated: true, help: 'single request body field as key=value (repeatable; parsed as JSON bool/number, otherwise string)' },
    ],
    positional: '<method> <path>',
    async run(ctx: CommandContext) {
      const method = requirePositional(ctx.positionals, 0, 'method', 'missing_method').toUpperCase()
      if (!(HTTP_METHODS as readonly string[]).includes(method)) {
        throw new CliError(`<method> must be ${HTTP_METHODS.join('|')}, got "${ctx.positionals[0]}"`, 'invalid_flag_value')
      }
      const rawPath = requirePositional(ctx.positionals, 1, 'path', 'missing_path')
      assertNoExtraPositionals(ctx.positionals, 2)
      const reqPath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`
      const hasInput = ctx.flags.has('input')
      const fields = repeatedValues(ctx.flags, 'field')
      if (method === 'GET' && (hasInput || fields.length > 0)) {
        throw new CliError('GET requests do not accept a request body; pass query parameters in the path instead', 'invalid_flag_value')
      }
      const hub = await ctx.hub()
      if (!hasInput && fields.length === 0) {
        printResult(ctx, await hub.request<unknown>(method, reqPath))
        return
      }
      const fieldsObj = parseKeyValues(fields, 'field')
      let body: unknown = fieldsObj
      if (hasInput) {
        const input = ctx.flags.get('input')
        if (fields.length > 0) {
          if (input === null || typeof input !== 'object' || Array.isArray(input)) {
            throw new CliError('--field cannot be combined with a non-object JSON --input', 'invalid_flag_value')
          }
          body = { ...(input as Record<string, unknown>), ...fieldsObj }
        } else {
          body = input
        }
      }
      printResult(ctx, await hub.request<unknown>(method, reqPath, { body }))
    },
  }]
}
