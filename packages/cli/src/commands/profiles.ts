/** Profile commands: list / get / read-resource / create / update / delete. */
import { PROFILE_STARTERS_MAX_ITEMS, validateProfileResources, validateProfileStarters, type Profile } from '@helmx/protocol'
import { flagValue, type FlagSpec } from '../args.js'
import { CliError } from '../errors.js'
import { formatTableHuman } from '../output.js'
import { type OperationCommands, requestCoreRoute } from './from-operations.js'
import type { CommandContext } from './shared.js'
import { CURRENT_CONVERSATION_FLAG, coerceMetaFlag, coerceTags, readLocalTextFile, resolveConversationFlag } from './shared.js'

const PROFILE_EXTRA_FLAGS: readonly FlagSpec[] = [
  { name: 'input', type: 'json', help: 'Profile JSON (alone on update = full replacement; with semantic flags = merge layer)' },
  { name: 'tags', type: 'string', help: 'comma-separated or JSON string array of tags (empty string or [] clears)' },
  { name: 'system-file', type: 'string', help: 'read SYSTEM.md from local file' },
  { name: 'all-skills', type: 'boolean', help: 'remove skills key to restore all available skills (mutually exclusive with --skills)' },
]

async function buildProfilePayload(
  { id, ...fields }: Record<string, unknown>, ctx: CommandContext, mode: 'create' | 'update',
): Promise<Record<string, unknown>> {
  const { flags } = ctx
  const { skills, starters } = fields
  if (skills !== undefined && (!Array.isArray(skills) || !skills.every((item) => typeof item === 'string'))) {
    throw new CliError('--skills must be a JSON string array (e.g. --skills \'["git-commit"]\', empty array [] disables all skills)', 'invalid_flag_value')
  }
  if (fields.resources !== undefined) {
    try { fields.resources = validateProfileResources(fields.resources) }
    catch (error) { throw new CliError(`--resources: ${error instanceof Error ? error.message : String(error)}`, 'invalid_flag_value') }
  }
  if (starters !== undefined) {
    if (!Array.isArray(starters)) throw new CliError(`--starters must be a JSON array (at most ${PROFILE_STARTERS_MAX_ITEMS} items)`, 'invalid_flag_value')
    fields.starters = validateProfileStarters(starters, { prefix: '--', fail: (msg) => { throw new CliError(msg, 'invalid_flag_value') } })
  }
  if (flags.has('tags')) fields.tags = coerceTags(flags.get('tags'))
  const systemFile = flagValue<string>(flags, 'system-file')
  const hasInput = flags.has('input')
  const hasSemantic = Object.keys(fields).length > 0 || systemFile !== undefined || flags.has('all-skills')
  if (!hasInput && !hasSemantic) {
    throw new CliError(
      `no fields provided: pass --input <json> or semantic flags (--name/--model/--thinking/--node/--cwd/--tags/--system[-file]/--skills/--all-skills/--starters/--resources/--restrict-to-cwd) (profiles ${mode})`,
      'missing_update_fields',
    )
  }

  let body: Record<string, unknown>
  if (mode === 'update' && hasSemantic) {
    if (typeof id !== 'string') throw new CliError('missing required path parameter id', 'missing_id')
    const current = await requestCoreRoute(await ctx.hub(), 'profiles.get', { id })
    if (!current || typeof current !== 'object' || Array.isArray(current)) {
      throw new CliError(`Hub response is not a Profile object (GET /api/profiles/${id})`, 'invalid_response')
    }
    body = { ...current }
    delete body['system']
    if (hasInput) Object.assign(body, coerceMetaFlag(flags.get('input'), 'input'))
  } else {
    body = hasInput ? { ...coerceMetaFlag(flags.get('input'), 'input') } : {}
  }

  Object.assign(body, fields)
  if (fields.system === undefined && systemFile !== undefined) {
    body.system = await readLocalTextFile(ctx, 'system-file', systemFile)
  }
  if (skills === undefined && flags.get('all-skills') === true) delete body.skills

  if (mode === 'create') {
    if (id !== undefined) {
      if (typeof body['id'] === 'string' && body['id'] !== id) {
        throw new CliError(`positional id "${id}" does not match id "${body['id']}" in --input`, 'invalid_flag_value')
      }
      body['id'] = id
    }
    return body
  }
  return { ...body, profileId: id, id }
}

const mutation = (mode: 'create' | 'update') => ({
  omitFlags: mode === 'create' ? ['managedByPlugin'] : ['managedByPlugin', 'profileId'],
  extraFlags: PROFILE_EXTRA_FLAGS,
  mutuallyExclusive: [['skills', 'all-skills']] as const,
  skipSchemaValidation: true,
  validateInput: (input: Record<string, unknown>, ctx: CommandContext) => buildProfilePayload(input, ctx, mode),
})

export const profiles = {
  'profiles.read_resource': {
    extraFlags: [CURRENT_CONVERSATION_FLAG],
    validateInput: (input, ctx) => {
      const conversationId = resolveConversationFlag(ctx.flags, ctx.env)
      return conversationId === undefined ? input : { ...input, conversationId }
    },
    validateResponse: 'Hub returned an invalid resource page',
  },
  'profiles.create': mutation('create'),
  'profiles.update': mutation('update'),
  'profiles.list': {
    formatHuman: formatTableHuman<Profile>([
      'id',
      ['name', p => p.name ?? ''],
      ['model', p => p.model ?? ''],
      ['node', p => p.nodeId ?? 'local'],
      ['cwd', p => p.cwd ?? ''],
    ]),
  },
} satisfies OperationCommands
