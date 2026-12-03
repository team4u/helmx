/** Skills commands: skills list / read.
 *
 * Scope model (node + optional workspace cwd):
 * - No flags: Hub global catalog semantics (GET /api/skills), unchanged.
 * - --current: resolve the conversation id from HELMX_CONVERSATION_ID, read that
 *   conversation's (nodeId, cwd) via GET /api/conversations/:id, then call the
 *   core skills HTTP endpoints with explicit coordinates only. The CLI never guesses
 *   a cwd locally.
 * - --node <id> [--cwd <dir>]: explicit node (alone = Hub + node machine-level
 *   skills; optional --cwd also merges workspace <cwd>/.helmx/skills); --cwd
 *   requires --node and both are mutually exclusive with --current.
 * Scoped calls go through the core skills endpoints (GET /api/skills/scoped/catalog
 * and GET /api/skills/:id?nodeId=...&cwd=...); responses are boundary-validated here
 * (external input) and failures surface verbatim.
 *
 * Companion skill kit commands (`helmx skill-kits status | record | export`) are dynamic plugin commands of
 * `builtin:skill-kits` (actions.ts, `cli.command` metadata; dynamic commands may not nest under the `skills`
 * core group) and therefore disappear with that plugin; they are intentionally not static core commands here.
 */
import {
  isPlainObject,
  SKILL_CORE_OPERATIONS,
  type SkillSummary,
} from '@helmx/protocol'
import { CliError } from '../errors.js'
import { flagValue, type FlagSpec } from '../args.js'
import type { HubClient } from '../hub-client.js'
import { commandsFromOperations } from './from-operations.js'
import { schemaFlag } from './schema-flag-overrides.js'
import type { CommandContext, CommandSpec } from './shared.js'
import {
  assertNoExtraPositionals,
  coerceMetaFlag,
  printPlainText,
  printResult,
  readTextFileFlag,
  requirePositional,
  resolveConversationTarget,
} from './shared.js'
import { printText } from '../output.js'

const SKILL_READ_SPEC = SKILL_CORE_OPERATIONS.find((op) => op.key === 'skills.read')!
const SKILL_SAVE_SPEC = SKILL_CORE_OPERATIONS.find((op) => op.key === 'skills.save')!

const SKILL_SAVE_FLAGS: readonly FlagSpec[] = [
  { name: 'input', type: 'json', help: 'Skill bundle JSON ({ skillMd, references? }); semantic flags merge on top' },
  schemaFlag(SKILL_SAVE_SPEC, 'skill-md', {
    required: false,
    help: 'full UTF-8 SKILL.md document text (mutually exclusive with --skill-md-file)',
  }),
  {
    name: 'skill-md-file',
    type: 'string',
    help: 'read SKILL.md text from a local UTF-8 file (mutually exclusive with --skill-md)',
  },
  schemaFlag(SKILL_SAVE_SPEC, 'references', {
    help: 'JSON object mapping relative paths (e.g. references/guide.md) to UTF-8 text ({} clears existing references)',
  }),
  {
    name: 'reference-file',
    type: 'string',
    repeated: true,
    help: 'load a reference file from disk as <relPath>=<localPath> (repeatable; merges into references)',
  },
]

function validateReferencesMap(raw: unknown, flagLabel: string): Record<string, string> {
  if (!isPlainObject(raw)) {
    throw new CliError(
      `${flagLabel} must be a JSON object mapping relative paths to string contents`,
      'invalid_flag_value',
    )
  }
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== 'string') {
      throw new CliError(
        `${flagLabel}["${key}"] must be a string`,
        'invalid_flag_value',
      )
    }
    out[key] = value
  }
  return out
}

async function runSkillsSave(ctx: CommandContext): Promise<void> {
  const id = requirePositional(ctx.positionals, 0, 'id')
  assertNoExtraPositionals(ctx.positionals, 1)

  const skillMdInline = flagValue<string>(ctx.flags, 'skill-md')
  const skillMdFile = flagValue<string>(ctx.flags, 'skill-md-file')
  if (skillMdInline !== undefined && skillMdFile !== undefined) {
    throw new CliError('--skill-md and --skill-md-file are mutually exclusive', 'conflicting_flags')
  }

  const body: Record<string, unknown> = ctx.flags.has('input')
    ? coerceMetaFlag(ctx.flags.get('input'), 'input')
    : {}

  if (body['references'] !== undefined) {
    body['references'] = validateReferencesMap(body['references'], '--input.references')
  }

  if (skillMdInline !== undefined) {
    body['skillMd'] = skillMdInline
  } else if (skillMdFile !== undefined) {
    body['skillMd'] = await readTextFileFlag(skillMdFile, 'skill-md-file', ctx.cwd)
  }

  if (ctx.flags.has('references')) {
    body['references'] = validateReferencesMap(ctx.flags.get('references'), '--references')
  }

  const refFiles = (ctx.flags.get('reference-file') as string[] | undefined) ?? []
  if (refFiles.length > 0) {
    const merged: Record<string, string> = {
      ...((body['references'] as Record<string, string> | undefined) ?? {}),
    }
    for (const spec of refFiles) {
      const eq = spec.indexOf('=')
      if (eq <= 0 || eq === spec.length - 1) {
        throw new CliError(
          `--reference-file expects <relPath>=<localPath>, got "${spec}"`,
          'invalid_flag_value',
        )
      }
      const relPath = spec.slice(0, eq).trim()
      const localPath = spec.slice(eq + 1).trim()
      if (relPath === '' || localPath === '') {
        throw new CliError(
          `--reference-file expects non-empty <relPath>=<localPath>, got "${spec}"`,
          'invalid_flag_value',
        )
      }
      merged[relPath] = await readTextFileFlag(localPath, 'reference-file', ctx.cwd)
    }
    body['references'] = merged
  }

  if (typeof body['skillMd'] !== 'string' || body['skillMd'].trim() === '') {
    throw new CliError(
      'missing required SKILL.md content: pass --skill-md, --skill-md-file, or --input',
      'missing_required_flag',
    )
  }

  const hub = await ctx.hub()
  printResult(ctx, await hub.put<SkillSummary>(`/api/skills/${encodeURIComponent(id)}`, body))
}

/** Skill scope flags shared by `skills list` and `skills read`. */
const SKILL_SCOPE_FLAGS = [
  { name: 'current', type: 'boolean' as const, help: 'scope to the current conversation workspace (reads HELMX_CONVERSATION_ID and resolves its nodeId/cwd first)' },
  { name: 'node', type: 'string' as const, help: 'explicit target node id (alone = Hub + node machine skills; optional --cwd adds workspace .helmx/skills; mutually exclusive with --current)' },
  { name: 'cwd', type: 'string' as const, help: 'optional workspace directory on --node (requires --node; mutually exclusive with --current)' },
]

/** Resolved skill scope: explicit node with optional workspace cwd. */
interface SkillScope {
  nodeId: string
  cwd?: string
}

/**
 * Resolve the skill scope from --current / --node / --cwd:
 * undefined keeps the Hub global semantics; --node works alone or with --cwd
 * (while --cwd alone without --node is rejected); --current never combines with
 * explicit coordinates (one scope per call, never merged). --current reads the
 * conversation's real (nodeId, cwd) from the Hub — the CLI must not invent a
 * local cwd, and a conversation without a bound workspace fails explicitly.
 */
async function resolveSkillScope(flags: Map<string, unknown>, env: NodeJS.ProcessEnv, hub: HubClient): Promise<SkillScope | undefined> {
  const current = flags.get('current') === true
  const nodeId = flagValue<string>(flags, 'node')
  const cwd = flagValue<string>(flags, 'cwd')
  if (current && (nodeId !== undefined || cwd !== undefined)) {
    throw new CliError('--current cannot be combined with --node/--cwd: pick one skill scope per call', 'conflicting_flags')
  }
  if (nodeId !== undefined && nodeId.trim() === '') {
    throw new CliError('--node must be a non-empty node id', 'invalid_flag_value')
  }
  if (cwd !== undefined && cwd.trim() === '') {
    throw new CliError('--cwd must be a non-empty workspace directory', 'invalid_flag_value')
  }
  if (cwd !== undefined && nodeId === undefined) {
    throw new CliError('--cwd requires --node to identify which node owns that directory', 'missing_required_flag')
  }
  if (current) {
    const conversationId = resolveConversationTarget(flags, undefined, env)
    // limit=1 keeps the detail payload light: only the summary's nodeId/cwd are read here
    const detail = await hub.get<Record<string, unknown>>(`/api/conversations/${conversationId}?limit=1`)
    if (detail === null || typeof detail !== 'object' || Array.isArray(detail)) {
      throw new CliError(`conversation ${conversationId} returned an invalid response (expected a detail object)`, 'invalid_response')
    }
    const convCwd = detail['cwd']
    if (typeof convCwd !== 'string' || convCwd.trim() === '') {
      throw new CliError(
        `conversation ${conversationId} has no bound workspace directory (cwd), so its workspace skill scope cannot be selected`,
        'conversation_without_cwd',
      )
    }
    const convNodeId = detail['nodeId']
    if (convNodeId !== undefined && typeof convNodeId !== 'string') {
      throw new CliError(`conversation ${conversationId} returned an invalid nodeId (expected a string)`, 'invalid_response')
    }
    return { nodeId: convNodeId !== undefined && convNodeId !== '' ? convNodeId : 'local', cwd: convCwd }
  }
  if (nodeId !== undefined) {
    return cwd !== undefined ? { nodeId, cwd } : { nodeId }
  }
  return undefined
}

/** Boundary-validated scoped skill catalog output (external HTTP input: shape-checked before use). */
interface SkillCatalogResult {
  nodeId: string
  cwd?: string
  skills: SkillSummary[]
  shadowedNodeSkillIds: string[]
  nodeUnavailable?: string
}

/** Validate a scoped skill catalog response at the CLI boundary; illegal shapes fail explicitly. */
function parseSkillCatalogResult(raw: unknown): SkillCatalogResult {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CliError('scoped skill catalog endpoint returned an invalid response (expected an object)', 'invalid_response')
  }
  const obj = raw as Record<string, unknown>
  if (typeof obj['nodeId'] !== 'string' || obj['nodeId'].trim() === '') {
    throw new CliError('scoped skill catalog endpoint returned an invalid response (expected a non-empty string nodeId)', 'invalid_response')
  }
  if (obj['cwd'] !== undefined && (typeof obj['cwd'] !== 'string' || obj['cwd'].trim() === '')) {
    throw new CliError('scoped skill catalog endpoint returned an invalid response (cwd must be a non-empty string when present)', 'invalid_response')
  }
  if (!Array.isArray(obj['skills']) || !obj['skills'].every(isSkillSummaryShape)) {
    throw new CliError('scoped skill catalog endpoint returned an invalid response (expected a skills array of {id,name,...})', 'invalid_response')
  }
  if (!Array.isArray(obj['shadowedNodeSkillIds']) || !obj['shadowedNodeSkillIds'].every((x) => typeof x === 'string')) {
    throw new CliError('scoped skill catalog endpoint returned an invalid response (expected a shadowedNodeSkillIds string array)', 'invalid_response')
  }
  if (obj['nodeUnavailable'] !== undefined && typeof obj['nodeUnavailable'] !== 'string') {
    throw new CliError('scoped skill catalog endpoint returned an invalid response (nodeUnavailable must be a string when present)', 'invalid_response')
  }
  return {
    nodeId: obj['nodeId'],
    ...(obj['cwd'] !== undefined ? { cwd: obj['cwd'] as string } : {}),
    skills: obj['skills'] as SkillSummary[],
    shadowedNodeSkillIds: obj['shadowedNodeSkillIds'] as string[],
    ...(obj['nodeUnavailable'] !== undefined ? { nodeUnavailable: obj['nodeUnavailable'] as string } : {}),
  }
}

/** Minimal structural check for a SkillSummary entry (id/name strings, references array). */
function isSkillSummaryShape(value: unknown): value is SkillSummary {
  if (value === null || typeof value !== 'object') return false
  const s = value as Record<string, unknown>
  return typeof s['id'] === 'string' && typeof s['name'] === 'string' && Array.isArray(s['references'])
}

export function skillsCommands(): CommandSpec[] {
  return commandsFromOperations(SKILL_CORE_OPERATIONS, {
    customHandlers: {
      'skills list': {
        description:
          'List available skills: Hub global catalog (GET /api/skills); --current or --node [--cwd] scope to a node and optional workspace (GET /api/skills/scoped/catalog)',
        flags: SKILL_SCOPE_FLAGS,
        async run(ctx: CommandContext) {
          assertNoExtraPositionals(ctx.positionals, 0)
          const hub = await ctx.hub()
          const scope = await resolveSkillScope(ctx.flags, ctx.env, hub)
          if (scope === undefined) {
            printResult(ctx, await hub.get<SkillSummary[]>('/api/skills'))
            return
          }
          const params = new URLSearchParams({ nodeId: scope.nodeId })
          if (scope.cwd !== undefined) params.set('cwd', scope.cwd)
          const result = parseSkillCatalogResult(await hub.get(`/api/skills/scoped/catalog?${params.toString()}`))
          if (ctx.json) {
            printResult(ctx, result)
            return
          }
          printText(ctx.io, result.cwd !== undefined ? `scope: node=${result.nodeId} cwd=${result.cwd}` : `scope: node=${result.nodeId}`)
          printResult(ctx, result.skills)
          if (result.shadowedNodeSkillIds.length > 0) {
            printText(ctx.io, `node skills shadowed by same-name Hub/agents versions: ${result.shadowedNodeSkillIds.join(', ')}`)
          }
          if (result.nodeUnavailable !== undefined) {
            printText(ctx.io, `node skill library unavailable: ${result.nodeUnavailable}`)
          }
        },
      },

      'skills read': {
        description:
          'Read a skill document (GET /api/skills/:id[?path=&nodeId=&cwd=]; defaults to SKILL.md); --current or --node [--cwd] read from a node and optional workspace',
        flags: [
          schemaFlag(SKILL_READ_SPEC, 'path', {
            help: "relative path to a file within the skill directory, e.g. 'references/xxx.md'",
          }),
          ...SKILL_SCOPE_FLAGS,
        ],
        positional: '<id>',
        async run(ctx: CommandContext) {
          const id = requirePositional(ctx.positionals, 0, 'id')
          assertNoExtraPositionals(ctx.positionals, 1)
          const p = flagValue<string>(ctx.flags, 'path')
          const hub = await ctx.hub()
          const scope = await resolveSkillScope(ctx.flags, ctx.env, hub)
          const params = new URLSearchParams()
          if (p !== undefined) params.set('path', p)
          if (scope !== undefined) {
            params.set('nodeId', scope.nodeId)
            if (scope.cwd !== undefined) params.set('cwd', scope.cwd)
          }
          const qs = params.toString()
          const res = await hub.get<{ text: string }>(`/api/skills/${encodeURIComponent(id)}${qs !== '' ? `?${qs}` : ''}`)
          if (typeof res?.text !== 'string') {
            throw new CliError('Hub returned an invalid skills read response (expected { text })', 'invalid_response')
          }
          if (ctx.json) printResult(ctx, res)
          else printPlainText(ctx, res.text)
        },
      },

      'skills save': {
        description:
          'Create or update a Hub custom skill bundle (PUT /api/skills/:id; writes <dataDir>/skills/<id>/SKILL.md and optional relative reference files)',
        flags: SKILL_SAVE_FLAGS,
        positional: '<id>',
        run: runSkillsSave,
      },
    },
  })
}
