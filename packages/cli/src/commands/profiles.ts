/** Profile commands: list / get / create / update / delete. */
import { PROFILE_CORE_OPERATIONS, PROFILE_STARTERS_MAX_ITEMS, validateProfileStarters, type Profile } from '@helmx/protocol'
import { flagValue, type FlagSpec } from '../args.js'
import { CliError } from '../errors.js'
import { formatTableHuman } from '../output.js'
import { commandsFromOperations, requestCoreRoute } from './from-operations.js'
import type { CommandContext, CommandSpec } from './shared.js'
import { coerceMetaFlag, coerceTags, readLocalTextFile } from './shared.js'

const PROFILE_STRING_FIELDS = [
  ['name', 'name'], ['model', 'model'], ['thinking', 'thinkingLevel'], ['node', 'nodeId'], ['cwd', 'cwd'],
] as const
const ALL_SEMANTIC_FLAGS = [
  ...PROFILE_STRING_FIELDS.map(([f]) => f), 'tags', 'system', 'system-file', 'skills', 'all-skills', 'starters', 'restrict-to-cwd',
] as const

const PROFILE_EXTRA_FLAGS: readonly FlagSpec[] = [
  { name: 'input', type: 'json', help: 'Profile JSON (alone on update = full replacement; with semantic flags = merge layer)' },
  { name: 'tags', type: 'string', help: 'comma-separated or JSON string array of tags (empty string or [] clears)' },
  { name: 'system-file', type: 'string', help: 'read SYSTEM.md from local file' },
  { name: 'all-skills', type: 'boolean', help: 'remove skills key to restore all available skills (mutually exclusive with --skills)' },
]

async function buildProfilePayload(ctx: CommandContext, mode: 'create' | 'update', id: string | undefined): Promise<Record<string, unknown>> {
  const { flags } = ctx
  if (flags.has('skills')) {
    const raw = flags.get('skills')
    if (!Array.isArray(raw) || !raw.every((x) => typeof x === 'string')) {
      throw new CliError('--skills must be a JSON string array (e.g. --skills \'["git-commit"]\', empty array [] disables all skills)', 'invalid_flag_value')
    }
  }
  const starters = flags.has('starters')
    ? (() => {
        const raw = flags.get('starters')
        if (!Array.isArray(raw)) throw new CliError(`--starters must be a JSON array (at most ${PROFILE_STARTERS_MAX_ITEMS} items)`, 'invalid_flag_value')
        return validateProfileStarters(raw, { prefix: '--', fail: (msg) => { throw new CliError(msg, 'invalid_flag_value') } })
      })()
    : undefined
  const parsedTags = flags.has('tags') ? coerceTags(flags.get('tags')) : undefined
  const hasInput = flags.has('input')
  const hasSemantic = ALL_SEMANTIC_FLAGS.some((f) => flags.has(f))
  if (!hasInput && !hasSemantic) {
    throw new CliError(
      `no fields provided: pass --input <json> or semantic flags (--name/--model/--thinking/--node/--cwd/--tags/--system[-file]/--skills/--all-skills/--starters/--restrict-to-cwd) (profiles ${mode})`,
      'missing_update_fields',
    )
  }

  let body: Record<string, unknown>
  if (mode === 'update' && hasSemantic) {
    const current = await requestCoreRoute<Profile>(await ctx.hub(), 'profiles.get', { id: id! })
    if (!current || typeof current !== 'object' || Array.isArray(current)) {
      throw new CliError(`Hub response is not a Profile object (GET /api/profiles/${id!})`, 'invalid_response')
    }
    body = { ...current }
    delete body['system']
    if (hasInput) Object.assign(body, coerceMetaFlag(flags.get('input'), 'input'))
  } else {
    body = hasInput ? { ...coerceMetaFlag(flags.get('input'), 'input') } : {}
  }

  if (mode === 'create' || hasSemantic) {
    for (const [flag, key] of PROFILE_STRING_FIELDS) {
      const v = flagValue<string>(flags, flag)
      if (v !== undefined) body[key] = v
    }
    if (parsedTags !== undefined) body['tags'] = parsedTags
    const systemInline = flagValue<string>(flags, 'system')
    if (systemInline !== undefined) body['system'] = systemInline
    else {
      const systemFile = flagValue<string>(flags, 'system-file')
      if (systemFile !== undefined) body['system'] = await readLocalTextFile('system-file', systemFile, ctx.cwd, ctx.env)
    }
    if (flags.has('skills')) body['skills'] = flags.get('skills')
    else if (flags.get('all-skills') === true) delete body['skills']
    if (starters !== undefined) body['starters'] = starters
    if (flags.get('restrict-to-cwd') !== undefined) body['restrictToCwd'] = flags.get('restrict-to-cwd')
  }

  if (mode === 'create') {
    if (id !== undefined) {
      if (typeof body['id'] === 'string' && body['id'] !== id) {
        throw new CliError(`positional id "${id}" does not match id "${body['id']}" in --input`, 'invalid_flag_value')
      }
      body['id'] = id
    }
    return body
  }
  return { ...body, profileId: id!, id: id! }
}

export function profilesCommands(): CommandSpec[] {
  return commandsFromOperations(PROFILE_CORE_OPERATIONS, {
    omitFlags: { 'profiles.create': ['managedByPlugin'], 'profiles.update': ['managedByPlugin', 'profileId'] },
    extraFlags: { 'profiles.create': PROFILE_EXTRA_FLAGS, 'profiles.update': PROFILE_EXTRA_FLAGS },
    mutuallyExclusive: { 'profiles.create': [['skills', 'all-skills']], 'profiles.update': [['skills', 'all-skills']] },
    skipSchemaValidation: new Set(['profiles.create', 'profiles.update']),
    validateInput: {
      'profiles.create': (input, ctx) => buildProfilePayload(ctx, 'create', input['id'] as string | undefined),
      'profiles.update': (input, ctx) => buildProfilePayload(ctx, 'update', input['id'] as string),
    },
    formatHuman: {
      'profiles.list': formatTableHuman<Profile>([
        { label: 'id', value: (p) => p.id },
        { label: 'name', value: (p) => p.name ?? '' },
        { label: 'model', value: (p) => p.model ?? '' },
        { label: 'node', value: (p) => p.nodeId ?? 'local' },
        { label: 'cwd', value: (p) => p.cwd ?? '' },
      ]),
    },
  })
}
