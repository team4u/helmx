/** Skills commands: list / read / save / delete. */
import {
  formatSkillOrigin,
  pickDefinedFields,
  isPlainObject,
  type SkillSummary,
  type SkillScopeTarget,
  type ScopedSkillCatalog,
} from '@helmx/protocol'
import { flagValue, type FlagSpec } from '../args.js'
import { CliError } from '../errors.js'
import { printText } from '../output.js'
import { type OperationCommands, operation, requestCoreRoute } from './from-operations.js'
import type { CommandContext } from './shared.js'
import {
  assertNoExtraPositionals,
  assertResponseSchema,
  printPlainText,
  printResult,
  readInputBaseObject,
  readLocalTextFile,
  repeatedValues,
  resolveConversationTarget,
} from './shared.js'

const SKILL_SCOPE_FLAGS: readonly FlagSpec[] = [
  { name: 'current', type: 'boolean', help: 'scope to current conversation workspace (HELMX_CONVERSATION_ID)' },
  { name: 'node', type: 'string', help: 'target node id (mutually exclusive with --current)' },
  { name: 'cwd', type: 'string', help: 'workspace directory on --node (requires --node; mutually exclusive with --current)' },
]

function validateReferencesMap(raw: unknown, flagLabel: string): Record<string, string> {
  if (!isPlainObject(raw)) {
    throw new CliError(`${flagLabel} must be a JSON object mapping relative paths to string contents`, 'invalid_flag_value')
  }
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== 'string') throw new CliError(`${flagLabel}["${k}"] must be a string`, 'invalid_flag_value')
    out[k] = v
  }
  return out
}

function resolveSkillScope(flags: Map<string, unknown>, env: NodeJS.ProcessEnv): SkillScopeTarget | undefined {
  const current = flags.get('current') === true
  const nodeId = flagValue<string>(flags, 'node')
  const cwd = flagValue<string>(flags, 'cwd')
  if (current && (nodeId !== undefined || cwd !== undefined)) {
    throw new CliError('--current cannot be combined with --node/--cwd: pick one skill scope per call', 'conflicting_flags')
  }
  if (nodeId !== undefined && nodeId.trim() === '') throw new CliError('--node must be a non-empty node id', 'invalid_flag_value')
  if (cwd !== undefined && cwd.trim() === '') throw new CliError('--cwd must be a non-empty workspace directory', 'invalid_flag_value')
  if (cwd !== undefined && nodeId === undefined) {
    throw new CliError('--cwd requires --node to identify which node owns that directory', 'missing_required_flag')
  }
  if (current) return { conversationId: resolveConversationTarget(flags, undefined, env) }
  return nodeId !== undefined ? (cwd !== undefined ? { nodeId, cwd } : { nodeId }) : undefined
}

function printSkillCatalog(ctx: CommandContext, skills: SkillSummary[]): void {
  printResult(ctx, skills)
  for (const { id, origin, shadowed, disableModelInvocation } of skills) {
    if (disableModelInvocation) printText(ctx.io, `${id} excluded from automatic suggestions`)
    if (origin) printText(ctx.io, `${id} source: ${formatSkillOrigin(origin)}`)
    for (const source of shadowed ?? []) printText(ctx.io, `${id} shadowed: ${formatSkillOrigin(source)}`)
  }
}

export const skills = {
  'skills.read': {
    flagAliases: { nodeId: 'node' },
    extraFlags: SKILL_SCOPE_FLAGS,
    skipSchemaValidation: true,
    validateInput: (input, ctx) => ({
      ...pickDefinedFields(input, 'id', 'path'), ...resolveSkillScope(ctx.flags, ctx.env),
    }),
    validateResponse: 'Hub returned an invalid skills read response (expected { text })',
    formatHuman: (ctx, res) => printPlainText(ctx, res.text),
  },
  'skills.save': {
    extraFlags: [
      { name: 'input', type: 'json', help: 'Skill bundle JSON ({ skillMd, references? }); semantic flags merge on top' },
      { name: 'skill-md', type: 'string', required: false, help: 'full UTF-8 SKILL.md document text (mutually exclusive with --skill-md-file)' },
      { name: 'skill-md-file', type: 'string', help: 'read SKILL.md text from local UTF-8 file (mutually exclusive with --skill-md)' },
      { name: 'reference-file', type: 'string', repeated: true, help: 'load reference file as <relPath>=<localPath> (repeatable)' },
    ],
    mutuallyExclusive: [['skill-md', 'skill-md-file']],
    skipSchemaValidation: true,
    validateInput: async (input, ctx) => {
      const body = readInputBaseObject(ctx.flags)
      if (body['references'] !== undefined) body['references'] = validateReferencesMap(body['references'], '--input.references')
      const inline = flagValue<string>(ctx.flags, 'skill-md')
      const file = flagValue<string>(ctx.flags, 'skill-md-file')
      if (inline !== undefined) body['skillMd'] = inline
      else if (file !== undefined) body['skillMd'] = await readLocalTextFile(ctx, 'skill-md-file', file)
      if (ctx.flags.has('references')) body['references'] = validateReferencesMap(ctx.flags.get('references'), '--references')
      const refFiles = repeatedValues(ctx.flags, 'reference-file')
      if (refFiles.length > 0) {
        const merged: Record<string, string> = { ...((body['references'] as Record<string, string> | undefined) ?? {}) }
        for (const spec of refFiles) {
          const eq = spec.indexOf('=')
          const relPath = eq > 0 ? spec.slice(0, eq).trim() : ''
          const localPath = eq > 0 ? spec.slice(eq + 1).trim() : ''
          if (!relPath || !localPath) {
            throw new CliError(`--reference-file expects non-empty <relPath>=<localPath>, got "${spec}"`, 'invalid_flag_value')
          }
          merged[relPath] = await readLocalTextFile(ctx, 'reference-file', localPath)
        }
        body['references'] = merged
      }
      if (typeof body['skillMd'] !== 'string' || body['skillMd'].trim() === '') {
        throw new CliError('missing required SKILL.md content: pass --skill-md, --skill-md-file, or --input', 'missing_required_flag')
      }
      return { ...body, id: input['id'] }
    },
  },
  'skills.list': {
    description: 'List available skills: Hub global catalog (GET /api/skills); --current or --node [--cwd] scope to a node and optional workspace',
    flags: [{ name: 'q', type: 'string', help: 'filter skills by case-insensitive keywords' }, ...SKILL_SCOPE_FLAGS],
    async run(ctx: CommandContext) {
      assertNoExtraPositionals(ctx.positionals, 0)
      const q = flagValue<string>(ctx.flags, 'q')
      if (q !== undefined && q.trim() === '') throw new CliError('--q must be a non-empty string', 'invalid_flag_value')
      const hub = await ctx.hub()
      const scope = resolveSkillScope(ctx.flags, ctx.env)
      if (!scope) {
        const skills = await requestCoreRoute(hub, 'skills.list', { q })
        return ctx.json ? printResult(ctx, skills) : printSkillCatalog(ctx, skills)
      }
      const result = assertResponseSchema<ScopedSkillCatalog>(
        operation('skills.catalog').outputSchema,
        await requestCoreRoute(hub, 'skills.catalog', { ...scope, q }),
        'scoped skill catalog endpoint returned an invalid response',
      )
      if (ctx.json) return printResult(ctx, result)
      printText(ctx.io, result.cwd !== undefined ? `scope: node=${result.nodeId} cwd=${result.cwd}` : `scope: node=${result.nodeId}`)
      printSkillCatalog(ctx, result.skills)
      const shadowed = [...new Set([...(result.shadowedHubSkillIds ?? []), ...result.shadowedNodeSkillIds])].sort()
      if (shadowed.length > 0) printText(ctx.io, `skill entries shadowed by higher-priority sources: ${shadowed.join(', ')}`)
      for (const diagnostic of result.diagnostics ?? []) {
        if (!result.nodeUnavailable?.includes(diagnostic)) printText(ctx.io, `skill discovery: ${diagnostic}`)
      }
      if (result.nodeUnavailable !== undefined) printText(ctx.io, `node skill library unavailable: ${result.nodeUnavailable}`)
    },
  },
} satisfies OperationCommands
