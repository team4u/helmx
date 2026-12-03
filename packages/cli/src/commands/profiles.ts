/**
 * Profile commands: profiles list/get/create/update/delete.
 * Driven by `@helmx/protocol` `PROFILE_CORE_OPERATIONS` via `commandsFromOperations`, with custom
 * composite handlers for `profiles create` and `profiles update`:
 *
 * PUT /api/profiles/:id uses full-replacement semantics (profiles.save overwrites profile.json):
 * - updates using semantic flags must GET the full Profile first, merge, and PUT so untouched
 *   bindings like nodeId/cwd/model/tags are never dropped (otherwise later conversations fall back to local);
 * - the full system text returned by GET is stripped and not sent back unless --system[-file] is explicitly given;
 *   MEMORY.md long-term memory is managed by builtin:memory (helmx memory get/set/configure);
 * - --input alone performs an explicit full replacement (without GET); combined with semantic flags it serves as a merge layer;
 * - create has no prior config to merge and constructs a new object from semantic flags / --input directly.
 */
import {
  MODEL_THINKING_LEVELS,
  PROFILE_CORE_OPERATIONS,
  PROFILE_STARTERS_MAX_ITEMS,
  PROFILE_STARTER_LABEL_MAX_LENGTH,
  PROFILE_STARTER_PROMPT_MAX_LENGTH,
  PROMPT_MODEL_SCOPES,
  REQUEST_SCHEMA_PATTERNS,
  type Profile,
} from '@helmx/protocol'
import { flagValue, type FlagSpec } from '../args.js'
import { CliError } from '../errors.js'
import type { HubClient } from '../hub-client.js'
import { printTableColumns } from '../output.js'
import { commandsFromOperations } from './from-operations.js'
import type { CommandContext, CommandSpec } from './shared.js'
import {
  assertNoExtraPositionals,
  coerceMetaFlag,
  coerceTags,
  printResult,
  readTextFileFlag,
  requirePositional,
} from './shared.js'

/** Semantic string flags -> Profile fields (--tags/--system[-file]/--skills/--all-skills/--starters are handled separately). */
const PROFILE_FIELD_FLAGS: ReadonlyArray<{ flag: string; key: string }> = [
  { flag: 'name', key: 'name' },
  { flag: 'model', key: 'model' },
  { flag: 'thinking', key: 'thinkingLevel' },
  { flag: 'node', key: 'nodeId' },
  { flag: 'cwd', key: 'cwd' },
]

const DOC_FLAGS = ['system', 'system-file'] as const
const SKILLS_FLAGS = ['skills', 'all-skills'] as const
const STARTERS_FLAGS = ['starters'] as const
const TAGS_FLAGS = ['tags'] as const
const BOOLEAN_FLAGS = ['restrict-to-cwd'] as const

const semanticFlags: FlagSpec[] = [
  { name: 'input', type: 'json', help: 'Profile JSON (when used alone on update = full replacement; with semantic flags = merge layer)' },
  ...PROFILE_FIELD_FLAGS.map(({ flag }) => ({ name: flag, type: 'string' }) as FlagSpec),
  { name: 'tags', type: 'string', help: 'comma-separated or JSON string array of tags (empty string or [] clears)' },
  { name: 'system', type: 'string', help: 'full SYSTEM.md text' },
  { name: 'system-file', type: 'string', help: 'read SYSTEM.md from local file' },
  { name: 'skills', type: 'json', help: 'skill allowlist JSON string array (e.g. \'["git-commit"]\'; [] disables all skills; mutually exclusive with --all-skills)' },
  { name: 'all-skills', type: 'boolean', help: 'remove skills key to restore all available skills (mutually exclusive with --skills)' },
  { name: 'starters', type: 'json', help: `prompt templates JSON array (e.g. '[{"label":"Weekly report","prompt":"Summarize {{range:7d|14d}} for {{dir@directory?}}","pinToEmpty":true,"model":"tier/reviewer","modelScope":"nextTurn"}]'; supports {{name}}/{{name=default}}/{{name:a|b}}/{{name?}}, @directory|@file|@model|@node|@profile slots, and modelScope (nextTurn|session), max ${PROFILE_STARTERS_MAX_ITEMS} items; [] clears)` },
  { name: 'restrict-to-cwd', type: 'boolean', help: 'restrict file tools (read/write/edit/register_artifact) and subagent cwd to the conversation working directory (guardrail, not an OS sandbox; --restrict-to-cwd=false disables)' },
]

/** Whether any semantic flag (excluding --input) was provided. */
function hasSemanticFlags(flags: Map<string, unknown>): boolean {
  return (
    PROFILE_FIELD_FLAGS.some(({ flag }) => flags.has(flag)) ||
    TAGS_FLAGS.some((flag) => flags.has(flag)) ||
    DOC_FLAGS.some((flag) => flags.has(flag)) ||
    SKILLS_FLAGS.some((flag) => flags.has(flag)) ||
    STARTERS_FLAGS.some((flag) => flags.has(flag)) ||
    BOOLEAN_FLAGS.some((flag) => flags.has(flag))
  )
}

/** Local validation for --tags: comma-separated or JSON string array (reject before making HTTP calls). */
function validateTagsFlag(flags: Map<string, unknown>): string[] | undefined {
  if (!flags.has('tags')) return undefined
  return coerceTags(flags.get('tags'))
}

/** Local validation for --skills/--all-skills: mutually exclusive + string array (reject before making HTTP calls). */
function validateSkillsFlags(flags: Map<string, unknown>): void {
  const hasSkills = flags.has('skills')
  const hasAll = flags.get('all-skills') === true
  if (hasSkills && hasAll) {
    throw new CliError('--skills and --all-skills are mutually exclusive', 'conflicting_flags')
  }
  if (hasSkills) {
    const raw = flags.get('skills')
    if (!Array.isArray(raw) || !raw.every((x) => typeof x === 'string')) {
      throw new CliError('--skills must be a JSON string array (e.g. --skills \'["git-commit"]\', empty array [] disables all skills)', 'invalid_flag_value')
    }
  }
}

/** Apply --skills/--all-skills to body (already validated; writes allowlist or deletes key to restore all). */
function applySkillsFlags(flags: Map<string, unknown>, body: Record<string, unknown>): void {
  if (flags.has('skills')) {
    body['skills'] = flags.get('skills')
  } else if (flags.get('all-skills') === true) {
    // Restore undefined = all currently available skills: explicitly delete key under full-replacement contract
    delete body['skills']
  }
}

const ALLOWED_STARTER_KEYS = new Set(['label', 'prompt', 'pinToEmpty', 'model', 'thinkingLevel', 'modelScope'])
const THINKING_LEVEL_SET: ReadonlySet<string> = new Set(MODEL_THINKING_LEVELS)
const MODEL_SCOPE_SET: ReadonlySet<string> = new Set(PROMPT_MODEL_SCOPES)

/** Local validation for --starters: array of { label, prompt, pinToEmpty?, model?, thinkingLevel?, modelScope? } objects (reject before making HTTP calls).
 * Matches Hub boundary rules: trimmed label non-empty <=24 code points, non-whitespace prompt <=4000 code points, max 20 items. */
function validateStartersFlag(flags: Map<string, unknown>): void {
  if (!flags.has('starters')) return
  const raw = flags.get('starters')
  if (!Array.isArray(raw)) {
    throw new CliError("--starters must be a JSON array (e.g. --starters '[{\"label\":\"Weekly report\",\"prompt\":\"...\"}]', empty array [] clears)", 'invalid_flag_value')
  }
  const codePoints = (text: string): number => {
    let count = 0
    for (const _ of text) count += 1
    return count
  }
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i]
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new CliError(`--starters[${i}] must be a { label, prompt, pinToEmpty?, model?, thinkingLevel?, modelScope? } object`, 'invalid_flag_value')
    }
    for (const key of Object.keys(item)) {
      if (!ALLOWED_STARTER_KEYS.has(key)) {
        throw new CliError(`--starters[${i}] only accepts label, prompt, pinToEmpty, model, thinkingLevel, and modelScope fields (unknown field '${key}')`, 'invalid_flag_value')
      }
    }
    const { label, prompt, pinToEmpty, model, thinkingLevel, modelScope } = item as Record<string, unknown>
    if (typeof label !== 'string') throw new CliError(`--starters[${i}].label must be a string`, 'invalid_flag_value')
    if (typeof prompt !== 'string') throw new CliError(`--starters[${i}].prompt must be a string`, 'invalid_flag_value')
    if (label.trim() === '') throw new CliError(`--starters[${i}].label cannot be empty after trimming`, 'invalid_flag_value')
    if (codePoints(label.trim()) > PROFILE_STARTER_LABEL_MAX_LENGTH) {
      throw new CliError(`--starters[${i}].label can have at most ${PROFILE_STARTER_LABEL_MAX_LENGTH} Unicode code points`, 'invalid_flag_value')
    }
    if (prompt.trim() === '') throw new CliError(`--starters[${i}].prompt cannot be whitespace-only`, 'invalid_flag_value')
    if (codePoints(prompt) > PROFILE_STARTER_PROMPT_MAX_LENGTH) {
      throw new CliError(`--starters[${i}].prompt can have at most ${PROFILE_STARTER_PROMPT_MAX_LENGTH} Unicode code points`, 'invalid_flag_value')
    }
    if (pinToEmpty !== undefined && typeof pinToEmpty !== 'boolean') {
      throw new CliError(`--starters[${i}].pinToEmpty must be a boolean`, 'invalid_flag_value')
    }
    if (model !== undefined) {
      if (typeof model !== 'string') throw new CliError(`--starters[${i}].model must be a string`, 'invalid_flag_value')
      if (model !== '' && !REQUEST_SCHEMA_PATTERNS.modelRef.test(model)) {
        throw new CliError(`--starters[${i}].model must be in provider/model format or an empty string`, 'invalid_flag_value')
      }
    }
    if (thinkingLevel !== undefined) {
      if (typeof thinkingLevel !== 'string') throw new CliError(`--starters[${i}].thinkingLevel must be a string`, 'invalid_flag_value')
      if (thinkingLevel !== '' && !THINKING_LEVEL_SET.has(thinkingLevel)) {
        throw new CliError(`--starters[${i}].thinkingLevel must be one of ${MODEL_THINKING_LEVELS.join(' | ')}`, 'invalid_flag_value')
      }
    }
    if (modelScope !== undefined) {
      if (typeof modelScope !== 'string') throw new CliError(`--starters[${i}].modelScope must be a string`, 'invalid_flag_value')
      if (modelScope !== '') {
        if (!MODEL_SCOPE_SET.has(modelScope)) {
          throw new CliError(`--starters[${i}].modelScope must be one of ${PROMPT_MODEL_SCOPES.join(' | ')}`, 'invalid_flag_value')
        }
        const hasModel = typeof model === 'string' && model !== ''
        const hasThinking = typeof thinkingLevel === 'string' && thinkingLevel !== ''
        if (!hasModel && !hasThinking) {
          throw new CliError(`--starters[${i}].modelScope requires model or thinkingLevel`, 'invalid_flag_value')
        }
      }
    }
  }
  if (raw.length > PROFILE_STARTERS_MAX_ITEMS) {
    throw new CliError(`--starters supports at most ${PROFILE_STARTERS_MAX_ITEMS} items`, 'invalid_flag_value')
  }
}

/** Apply --starters to body: write only when explicitly passed ([] writes empty array to clear and restore defaults). */
function applyStartersFlag(flags: Map<string, unknown>, body: Record<string, unknown>): void {
  if (flags.has('starters')) body['starters'] = flags.get('starters')
}

/** Apply semantic flags to body (write only when given; inline overrides -file when both are passed). */
async function applySemanticFlags(
  flags: Map<string, unknown>,
  body: Record<string, unknown>,
  cwd: string,
  parsedTags: string[] | undefined,
): Promise<void> {
  for (const { flag, key } of PROFILE_FIELD_FLAGS) {
    const v = flagValue<string>(flags, flag)
    if (v !== undefined) body[key] = v
  }
  if (parsedTags !== undefined) body['tags'] = parsedTags
  const systemInline = flagValue<string>(flags, 'system')
  if (systemInline !== undefined) body.system = systemInline
  else {
    const systemFile = flagValue<string>(flags, 'system-file')
    if (systemFile !== undefined) body.system = await readTextFileFlag(systemFile, 'system-file', cwd)
  }
  applySkillsFlags(flags, body)
  applyStartersFlag(flags, body)
  // Boolean semantic flags: write only when explicitly passed (full-replacement merge preserves the rest).
  const restrictToCwd = flags.get('restrict-to-cwd')
  if (restrictToCwd !== undefined) body['restrictToCwd'] = restrictToCwd
}

/**
 * Base object for update merges: GET full Profile and strip full system text
 * (sending system back on PUT rewrites SYSTEM.md; only write when --system[-file] is explicit).
 * Rethrows GET error envelope as-is if the Profile does not exist (cannot blind-edit under full replacement).
 */
async function fetchProfileBase(hub: HubClient, id: string): Promise<Record<string, unknown>> {
  const current = await hub.get<Profile>(`/api/profiles/${encodeURIComponent(id)}`)
  if (current === null || typeof current !== 'object' || Array.isArray(current)) {
    throw new CliError(`Hub response is not a Profile object (GET /api/profiles/${id})`, 'invalid_response')
  }
  const base: Record<string, unknown> = { ...current }
  delete base['system']
  return base
}

async function runProfilesCreate(ctx: CommandContext): Promise<void> {
  const id = ctx.positionals[0]
  assertNoExtraPositionals(ctx.positionals, 1)
  validateSkillsFlags(ctx.flags)
  validateStartersFlag(ctx.flags)
  const parsedTags = validateTagsFlag(ctx.flags)
  const hasInput = ctx.flags.has('input')
  if (!hasInput && !hasSemanticFlags(ctx.flags)) {
    throw new CliError(
      'no fields provided: pass --input <json> or semantic flags (--name/--model/--thinking/--node/--cwd/--tags/--system[-file]/--skills/--all-skills/--starters/--restrict-to-cwd) (profiles create)',
      'missing_update_fields',
    )
  }
  const body: Record<string, unknown> = hasInput ? coerceMetaFlag(ctx.flags.get('input'), 'input') : {}
  await applySemanticFlags(ctx.flags, body, ctx.cwd, parsedTags)
  if (id !== undefined) {
    if (typeof body['id'] === 'string' && body['id'] !== id) {
      throw new CliError(`positional id "${id}" does not match id "${String(body['id'])}" in --input`, 'invalid_flag_value')
    }
    body['id'] = id
  }
  const hub = await ctx.hub()
  printResult(ctx, await hub.post<Profile>('/api/profiles', body))
}

async function runProfilesUpdate(ctx: CommandContext): Promise<void> {
  const id = requirePositional(ctx.positionals, 0, 'id')
  assertNoExtraPositionals(ctx.positionals, 1)
  validateSkillsFlags(ctx.flags)
  validateStartersFlag(ctx.flags)
  const parsedTags = validateTagsFlag(ctx.flags)
  const hasInput = ctx.flags.has('input')
  const semantic = hasSemanticFlags(ctx.flags)
  if (!hasInput && !semantic) {
    throw new CliError(
      'no fields provided: pass --input <json> or semantic flags (--name/--model/--thinking/--node/--cwd/--tags/--system[-file]/--skills/--all-skills/--starters/--restrict-to-cwd) (profiles update)',
      'missing_update_fields',
    )
  }
  const hub = await ctx.hub()
  let body: Record<string, unknown>
  if (semantic) {
    // Full-replacement contract: GET and merge first so untouched fields (nodeId/cwd/model/tags...) are preserved
    body = await fetchProfileBase(hub, id)
    if (hasInput) Object.assign(body, coerceMetaFlag(ctx.flags.get('input'), 'input'))
    await applySemanticFlags(ctx.flags, body, ctx.cwd, parsedTags)
  } else {
    // --input alone: explicit full replacement (caller guarantees completeness)
    body = coerceMetaFlag(ctx.flags.get('input'), 'input')
  }
  body['id'] = id
  printResult(ctx, await hub.put<Profile>(`/api/profiles/${encodeURIComponent(id)}`, body))
}

export function profilesCommands(): CommandSpec[] {
  return commandsFromOperations(PROFILE_CORE_OPERATIONS, {
    formatHuman: {
      'profiles.list': (ctx, result) => {
        if (!Array.isArray(result)) {
          printResult(ctx, result)
          return
        }
        printTableColumns(ctx.io, result as Profile[], [
          { label: 'id', value: (p) => p.id },
          { label: 'name', value: (p) => p.name ?? '' },
          { label: 'model', value: (p) => p.model ?? '' },
          { label: 'node', value: (p) => p.nodeId ?? 'local' },
          { label: 'cwd', value: (p) => p.cwd ?? '' },
        ])
      },
    },
    customHandlers: {
      'profiles create': {
        description: 'Create a Profile (POST /api/profiles; semantic flags or --input)',
        flags: semanticFlags,
        positional: '[id]',
        run: runProfilesCreate,
      },
      'profiles update': {
        description:
          'Update a Profile (PUT /api/profiles/:id full replacement; semantic flags auto-GET and merge to preserve untouched fields, --input alone replaces in full)',
        flags: semanticFlags,
        positional: '<id>',
        run: runProfilesUpdate,
      },
    },
  })
}
