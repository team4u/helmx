/**
 * Profile commands: profiles list / get / create / update / delete.
 *
 * PUT /api/profiles/:id uses full-replacement semantics (profiles.save overwrites profile.json):
 * - updates using semantic flags must GET the full Profile first, merge, and PUT so untouched
 *   bindings like nodeId/cwd/model/tags are never dropped (otherwise later conversations fall back to local);
 * - the full system text returned by GET is stripped and not sent back unless --system[-file] is explicit;
 * - --input alone performs an explicit full replacement (without GET); with semantic flags it acts as a merge layer;
 * - create constructs a new object from semantic flags / --input directly.
 */
import {
  PROFILE_CORE_OPERATIONS,
  PROFILE_STARTERS_MAX_ITEMS,
  validateProfileStarters,
  type Profile,
} from '@helmx/protocol'
import { flagValue, type FlagSpec } from '../args.js'
import { CliError } from '../errors.js'
import { formatTableHuman } from '../output.js'
import { commandsFromOperations, requestCoreRoute } from './from-operations.js'
import type { CommandContext, CommandSpec } from './shared.js'
import { coerceMetaFlag, coerceTags, readLocalTextFile } from './shared.js'

const PROFILE_STRING_FIELDS = [
  ['name', 'name'],
  ['model', 'model'],
  ['thinking', 'thinkingLevel'],
  ['node', 'nodeId'],
  ['cwd', 'cwd'],
] as const

const ALL_SEMANTIC_FLAG_NAMES = [
  ...PROFILE_STRING_FIELDS.map(([f]) => f),
  'tags',
  'system',
  'system-file',
  'skills',
  'all-skills',
  'starters',
  'restrict-to-cwd',
] as const

const PROFILE_EXTRA_FLAGS: readonly FlagSpec[] = [
  {
    name: 'input',
    type: 'json',
    help: 'Profile JSON (when used alone on update = full replacement; with semantic flags = merge layer)',
  },
  { name: 'tags', type: 'string', help: 'comma-separated or JSON string array of tags (empty string or [] clears)' },
  { name: 'system-file', type: 'string', help: 'read SYSTEM.md from local file' },
  {
    name: 'all-skills',
    type: 'boolean',
    help: 'remove skills key to restore all available skills (mutually exclusive with --skills)',
  },
]

const PROFILE_FLAG_HELP: Readonly<Record<string, string>> = {
  thinking: '',
  system: 'full SYSTEM.md text',
  skills:
    'skill allowlist JSON string array (e.g. \'["git-commit"]\'; [] disables all skills; mutually exclusive with --all-skills)',
  starters: `prompt templates JSON array (e.g. '[{"label":"Weekly report","prompt":"Summarize {{range:7d|14d}} for {{dir@directory?}}","pinToEmpty":true,"autoSend":false,"model":"tier/reviewer","modelScope":"nextTurn"}]'; supports {{name}}/{{name=default}}/{{name:a|b}}/{{name?}}, @directory|@file|@model|@node|@profile slots, autoSend (slotless prompts only), and modelScope (nextTurn|session), max ${PROFILE_STARTERS_MAX_ITEMS} items; [] clears)`,
  'restrict-to-cwd':
    'restrict file tools (read/write/edit/register_artifact) and subagent cwd to the conversation working directory (guardrail, not an OS sandbox; --restrict-to-cwd=false disables)',
}

const PROFILE_FLAG_ORDER = [
  'input',
  'name',
  'model',
  'thinking',
  'node',
  'cwd',
  'tags',
  'system',
  'system-file',
  'skills',
  'all-skills',
  'starters',
  'restrict-to-cwd',
]

async function buildProfilePayload(
  ctx: CommandContext,
  mode: 'create' | 'update',
  id: string | undefined,
): Promise<Record<string, unknown>> {
  const { flags } = ctx
  if (flags.has('skills') && flags.get('all-skills') === true) {
    throw new CliError('--skills and --all-skills are mutually exclusive', 'conflicting_flags')
  }
  if (flags.has('skills')) {
    const raw = flags.get('skills')
    if (!Array.isArray(raw) || !raw.every((x) => typeof x === 'string')) {
      throw new CliError(
        '--skills must be a JSON string array (e.g. --skills \'["git-commit"]\', empty array [] disables all skills)',
        'invalid_flag_value',
      )
    }
  }
  const starters = flags.has('starters')
    ? (() => {
        const raw = flags.get('starters')
        if (!Array.isArray(raw)) {
          throw new CliError(
            `--starters must be a JSON array (e.g. --starters '[{"label":"Weekly report","prompt":"..."}]', empty array [] clears; at most ${PROFILE_STARTERS_MAX_ITEMS} items)`,
            'invalid_flag_value',
          )
        }
        return validateProfileStarters(raw, {
          prefix: '--',
          fail: (msg) => {
            throw new CliError(msg, 'invalid_flag_value')
          },
        })
      })()
    : undefined
  const parsedTags = flags.has('tags') ? coerceTags(flags.get('tags')) : undefined
  const hasInput = flags.has('input')
  const hasSemantic = ALL_SEMANTIC_FLAG_NAMES.some((f) => flags.has(f))
  if (!hasInput && !hasSemantic) {
    throw new CliError(
      `no fields provided: pass --input <json> or semantic flags (--name/--model/--thinking/--node/--cwd/--tags/--system[-file]/--skills/--all-skills/--starters/--restrict-to-cwd) (profiles ${mode})`,
      'missing_update_fields',
    )
  }

  let body: Record<string, unknown>
  if (mode === 'update' && hasSemantic) {
    const current = await requestCoreRoute<Profile>(await ctx.hub(), 'profiles.get', { id: id! })
    if (current === null || typeof current !== 'object' || Array.isArray(current)) {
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
    description: {
      'profiles.create': 'Create a Profile (POST /api/profiles; semantic flags or --input)',
      'profiles.update':
        'Update a Profile (PUT /api/profiles/:id full replacement; semantic flags auto-GET and merge to preserve untouched fields, --input alone replaces in full)',
    },
    omitFlags: {
      'profiles.create': ['managedByPlugin'],
      'profiles.update': ['managedByPlugin', 'profileId'],
    },
    extraFlags: { 'profiles.create': PROFILE_EXTRA_FLAGS, 'profiles.update': PROFILE_EXTRA_FLAGS },
    flagHelp: { 'profiles.create': PROFILE_FLAG_HELP, 'profiles.update': PROFILE_FLAG_HELP },
    flagOrder: { 'profiles.create': PROFILE_FLAG_ORDER, 'profiles.update': PROFILE_FLAG_ORDER },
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
