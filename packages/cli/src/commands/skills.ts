/** Skills commands: list / read / save / delete / kits / kits-record / export-kit. */
import { lstatSync, mkdirSync, realpathSync, type Stats } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { atomicWriteFile } from '@helmx/env-io'
import {
  assertSafeSkillRelativePath,
  assertSkillId,
  compareCodeUnit,
  isPlainObject,
  SKILL_CORE_OPERATIONS,
  SKILL_KIT_PLUGIN_MODES,
  type SkillKitExportPluginInput,
  type SkillKitExportResult,
  type SkillKitPluginExportMode,
  type SkillKitStatusSummary,
  type SkillKitsStatusResponse,
  type SkillSummary,
} from '@helmx/protocol'
import { flagValue, type FlagSpec } from '../args.js'
import { CliError } from '../errors.js'
import type { HubClient } from '../hub-client.js'
import { printText } from '../output.js'
import { commandsFromOperations, requestCoreRoute } from './from-operations.js'
import type { CommandContext, CommandSpec } from './shared.js'
import {
  assertNoExtraPositionals,
  assertResponseSchema,
  errMessage,
  printPlainText,
  printResult,
  readInputBaseObject,
  readLocalTextFile,
  repeatedValues,
  requirePositional,
  resolveConversationTarget,
} from './shared.js'

interface SkillScope {
  nodeId: string
  cwd?: string
}

interface SkillCatalogResult {
  nodeId: string
  cwd?: string
  skills: SkillSummary[]
  shadowedNodeSkillIds: string[]
  nodeUnavailable?: string
}

const CATALOG_OP = SKILL_CORE_OPERATIONS.find((op) => op.key === 'skills.catalog')!
const PLUGIN_EXPORT_MODE_SET: ReadonlySet<string> = new Set(SKILL_KIT_PLUGIN_MODES)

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

async function resolveSkillScope(flags: Map<string, unknown>, env: NodeJS.ProcessEnv, hub: HubClient): Promise<SkillScope | undefined> {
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
  if (current) {
    const conversationId = resolveConversationTarget(flags, undefined, env)
    const detail = await requestCoreRoute<Record<string, unknown>>(hub, 'conversations.get', { conversationId, limit: 1 })
    if (!isPlainObject(detail)) throw new CliError(`conversation ${conversationId} returned an invalid response (expected a detail object)`, 'invalid_response')
    const convCwd = detail['cwd']
    if (typeof convCwd !== 'string' || convCwd.trim() === '') {
      throw new CliError(`conversation ${conversationId} has no bound workspace directory (cwd), so its workspace skill scope cannot be selected`, 'conversation_without_cwd')
    }
    const convNodeId = detail['nodeId']
    if (convNodeId !== undefined && typeof convNodeId !== 'string') {
      throw new CliError(`conversation ${conversationId} returned an invalid nodeId (expected a string)`, 'invalid_response')
    }
    return { nodeId: convNodeId || 'local', cwd: convCwd }
  }
  return nodeId !== undefined ? (cwd !== undefined ? { nodeId, cwd } : { nodeId }) : undefined
}

function parseExportPluginFlag(spec: string): SkillKitExportPluginInput {
  const trimmed = spec.trim()
  if (!trimmed) throw new CliError('--plugin expects <id[:bundle|source|reference][=source]>, got empty string', 'invalid_flag_value')
  const eq = trimmed.indexOf('=')
  const head = (eq >= 0 ? trimmed.slice(0, eq) : trimmed).trim()
  const explicitSource = eq >= 0 ? trimmed.slice(eq + 1).trim() : undefined
  if (eq >= 0 && !explicitSource) throw new CliError(`--plugin "${spec}" has an empty remote source after "="`, 'invalid_flag_value')
  const lastColon = head.lastIndexOf(':')
  const id = (lastColon === -1 ? head : head.slice(0, lastColon)).trim()
  const rawMode = lastColon === -1 ? 'bundle' : head.slice(lastColon + 1).trim()
  if (!PLUGIN_EXPORT_MODE_SET.has(rawMode)) {
    throw new CliError(`--plugin "${spec}" has unsupported export mode "${rawMode}" (expected bundle | source | reference)`, 'invalid_flag_value')
  }
  if (!id) throw new CliError(`--plugin "${spec}" is missing plugin id`, 'invalid_flag_value')
  const mode = rawMode as SkillKitPluginExportMode
  if (explicitSource !== undefined && mode !== 'reference') {
    throw new CliError(`--plugin "${spec}" specifies "=source", which is only valid with ":reference" mode`, 'invalid_flag_value')
  }
  return { id, mode, ...(explicitSource !== undefined ? { source: explicitSource } : {}) }
}

function lstatOptional(p: string): Stats | undefined {
  try { return lstatSync(p) } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw err
  }
}

function assertSafeLocalOutDir(targetDir: string): void {
  if (dirname(targetDir) === targetDir) throw new CliError(`refusing to export skill kit directly into filesystem root: ${targetDir}`, 'invalid_target_dir')
  const st = lstatOptional(targetDir)
  if (st?.isSymbolicLink()) throw new CliError(`target directory "${targetDir}" is a symlink; refusing to write exported kit`, 'invalid_target_dir')
  if (st && !st.isDirectory()) throw new CliError(`target path "${targetDir}" exists and is not a directory`, 'invalid_target_dir')
}

async function writeExportedKitFilesAtomically(targetDir: string, files: Readonly<Record<string, string>>): Promise<string[]> {
  assertSafeLocalOutDir(targetDir)
  const seen = new Set<string>()
  const entries = Object.entries(files)
    .map(([rawRel, content]) => {
      let rel: string
      try { rel = assertSafeSkillRelativePath(rawRel) } catch (err) {
        throw new CliError(`Hub returned unsafe relative file path "${rawRel}": ${errMessage(err)}`, 'invalid_response')
      }
      if (seen.has(rel)) throw new CliError(`Hub returned duplicate file path "${rel}"`, 'invalid_response')
      seen.add(rel)
      return { rel, content }
    })
    .sort((a, b) => compareCodeUnit(a.rel, b.rel))

  for (let i = 1; i < entries.length; i++) {
    if (entries[i]!.rel.startsWith(`${entries[i - 1]!.rel}/`)) {
      throw new CliError(`Hub returned conflicting exported paths "${entries[i - 1]!.rel}" and "${entries[i]!.rel}"`, 'invalid_response')
    }
  }
  mkdirSync(targetDir, { recursive: true })
  const rootReal = realpathSync(targetDir)
  for (const { rel } of entries) {
    const segs = rel.split('/')
    let cur = targetDir
    for (let i = 0; i < segs.length; i++) {
      cur = join(cur, segs[i]!)
      const st = lstatOptional(cur)
      if (!st) break
      if (st.isSymbolicLink()) throw new CliError(`refusing to write through symlink at "${rel}" inside "${targetDir}"`, 'invalid_target_dir')
      const isLast = i === segs.length - 1
      if (isLast && !st.isFile()) throw new CliError(`existing path "${rel}" inside "${targetDir}" is not a regular file`, 'invalid_target_dir')
      if (!isLast && !st.isDirectory()) throw new CliError(`existing parent path "${segs.slice(0, i + 1).join('/')}" inside "${targetDir}" is not a directory`, 'invalid_target_dir')
    }
  }
  for (const { rel, content } of entries) {
    const dest = join(targetDir, rel)
    const parent = dirname(dest)
    mkdirSync(parent, { recursive: true })
    const parentReal = realpathSync(parent)
    if (parentReal !== rootReal && !parentReal.startsWith(rootReal + sep)) {
      throw new CliError(`target path "${rel}" escapes "${targetDir}"`, 'invalid_target_dir')
    }
    await atomicWriteFile(dest, content)
  }
  return entries.map((e) => e.rel)
}

function formatKitSummaryLine(kit: SkillKitStatusSummary): string {
  const ver = kit.version !== undefined ? ` v${kit.version}` : ''
  const src = kit.source !== undefined ? ` [${kit.source}]` : ''
  if (kit.status === 'invalid_manifest') return `${kit.skillId}${src}: invalid_manifest (${kit.error ?? 'manifest error'})`
  const parts = [
    ...(kit.profiles.length > 0 ? [`profiles=${kit.profiles.map((p) => `${p.id}:${p.status}`).join(',')}`] : []),
    ...(kit.templates.length > 0 ? [`templates=${kit.templates.map((t) => `${t.id}:${t.status}`).join(',')}`] : []),
    ...(kit.plugins.length > 0 ? [`plugins=${kit.plugins.map((p) => `${p.id}:${p.status}${p.contentChanged ? '(changed)' : ''}`).join(',')}`] : []),
  ]
  return `${kit.skillId}${ver}${src}: ${kit.status}${parts.length > 0 ? ` (${parts.join(' | ')})` : ''}`
}

export function skillsCommands(): CommandSpec[] {
  return commandsFromOperations(SKILL_CORE_OPERATIONS, {
    positional: { 'skills.kits_export': '<outDir>' },
    flagAliases: {
      'skills.read': { nodeId: 'node' },
      'skills.kits_status': { nodeId: 'node' },
      'skills.kits_record': { nodeId: 'node', profiles: 'profile', templates: 'template', plugins: 'plugin' },
      'skills.kits_export': { profiles: 'profile', templates: 'template', plugins: 'plugin', includeReferencedSkills: 'with-skills' },
    },
    extraFlags: {
      'skills.read': SKILL_SCOPE_FLAGS,
      'skills.save': [
        { name: 'input', type: 'json', help: 'Skill bundle JSON ({ skillMd, references? }); semantic flags merge on top' },
        { name: 'skill-md', type: 'string', required: false, help: 'full UTF-8 SKILL.md document text (mutually exclusive with --skill-md-file)' },
        { name: 'skill-md-file', type: 'string', help: 'read SKILL.md text from local UTF-8 file (mutually exclusive with --skill-md)' },
        { name: 'reference-file', type: 'string', repeated: true, help: 'load reference file as <relPath>=<localPath> (repeatable)' },
      ],
      'skills.kits_status': SKILL_SCOPE_FLAGS,
      'skills.kits_record': [
        { name: 'input', type: 'json', help: 'Raw JSON body for POST /api/skills/kits/:id/record; semantic flags merge on top' },
        { name: 'profile', type: 'string', repeated: true, help: 'profile ID(s) to record (repeatable)' },
        { name: 'template', type: 'string', repeated: true, help: 'template ID(s) to record (repeatable)' },
        { name: 'plugin', type: 'string', repeated: true, help: 'plugin ID(s) to record (repeatable)' },
        ...SKILL_SCOPE_FLAGS,
      ],
      'skills.kits_export': [
        { name: 'input', type: 'json', help: 'Raw JSON body for POST /api/skills/kits/export; semantic flags merge on top' },
        { name: 'skill-id', type: 'string', required: false, help: 'exported skill ID (defaults to basename of <outDir>)' },
        { name: 'profile', type: 'string', repeated: true, help: 'profile ID to export (repeatable)' },
        { name: 'template', type: 'string', repeated: true, help: 'global prompt template ID to export (repeatable)' },
        { name: 'plugin', type: 'string', repeated: true, help: 'external plugin as <id[:bundle|source|reference][=remoteSource]> (repeatable)' },
      ],
    },
    mutuallyExclusive: { 'skills.save': [['skill-md', 'skill-md-file']] },
    parsePositionals: {
      'skills.kits_export': (_input, ctx) => {
        const outDirRaw = requirePositional(ctx.positionals, 0, 'outDir')
        assertNoExtraPositionals(ctx.positionals, 1)
        assertSafeLocalOutDir(resolve(ctx.cwd, outDirRaw))
      },
    },
    skipSchemaValidation: new Set(['skills.read', 'skills.save', 'skills.kits_status', 'skills.kits_record', 'skills.kits_export']),
    validateInput: {
      'skills.read': async (input, ctx) => ({
        id: input['id'],
        ...(input['path'] !== undefined ? { path: input['path'] } : {}),
        ...((await resolveSkillScope(ctx.flags, ctx.env, await ctx.hub())) ?? {}),
      }),
      'skills.save': async (input, ctx) => {
        const body = readInputBaseObject(ctx.flags)
        if (body['references'] !== undefined) body['references'] = validateReferencesMap(body['references'], '--input.references')
        const inline = flagValue<string>(ctx.flags, 'skill-md')
        const file = flagValue<string>(ctx.flags, 'skill-md-file')
        if (inline !== undefined) body['skillMd'] = inline
        else if (file !== undefined) body['skillMd'] = await readLocalTextFile('skill-md-file', file, ctx.cwd, ctx.env)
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
            merged[relPath] = await readLocalTextFile('reference-file', localPath, ctx.cwd, ctx.env)
          }
          body['references'] = merged
        }
        if (typeof body['skillMd'] !== 'string' || body['skillMd'].trim() === '') {
          throw new CliError('missing required SKILL.md content: pass --skill-md, --skill-md-file, or --input', 'missing_required_flag')
        }
        return { ...body, id: input['id'] }
      },
      'skills.kits_status': async (_input, ctx) => ({ ...((await resolveSkillScope(ctx.flags, ctx.env, await ctx.hub())) ?? {}) }),
      'skills.kits_record': async (input, ctx) => {
        const body = readInputBaseObject(ctx.flags)
        Object.assign(body, (await resolveSkillScope(ctx.flags, ctx.env, await ctx.hub())) ?? {})
        if (ctx.flags.get('remove') === true) body['remove'] = true
        for (const [flag, key] of [['profile', 'profiles'], ['template', 'templates'], ['plugin', 'plugins']] as const) {
          const vals = repeatedValues(ctx.flags, flag)
          if (vals.length > 0) body[key] = vals
        }
        return { ...body, id: input['id'] }
      },
      'skills.kits_export': (_input, ctx) => {
        const targetDir = resolve(ctx.cwd, ctx.positionals[0]!)
        const body = readInputBaseObject(ctx.flags)
        body['skillId'] = flagValue<string>(ctx.flags, 'skill-id') ?? body['skillId'] ?? basename(targetDir)
        if (typeof body['skillId'] !== 'string') throw new CliError('skillId must be a valid skill identifier string', 'invalid_flag_value')
        try { assertSkillId(body['skillId']) } catch (err) {
          throw new CliError(`invalid skillId "${body['skillId']}" (pass --skill-id <valid-id>): ${errMessage(err)}`, 'invalid_flag_value')
        }
        for (const key of ['name', 'description', 'version'] as const) {
          const val = flagValue<string>(ctx.flags, key)
          if (val !== undefined) body[key] = val
        }
        for (const [flag, key] of [['profile', 'profiles'], ['template', 'templates']] as const) {
          const vals = repeatedValues(ctx.flags, flag)
          if (vals.length > 0) body[key] = vals
        }
        const plugins = repeatedValues(ctx.flags, 'plugin')
        if (plugins.length > 0) body['plugins'] = plugins.map(parseExportPluginFlag)
        if (ctx.flags.get('with-skills') === true) body['includeReferencedSkills'] = true
        if (ctx.flags.get('allow-suspected-secrets') === true) body['allowSuspectedSecrets'] = true
        return body
      },
    },
    validateResponse: {
      'skills.read': 'Hub returned an invalid skills read response (expected { text })',
      'skills.kits_status': (res) => {
        const kits = isPlainObject(res) && Array.isArray(res['kits']) ? res['kits'] : undefined
        if (
          !kits ||
          kits.some(
            (k) =>
              !isPlainObject(k) || typeof k['skillId'] !== 'string' || typeof k['status'] !== 'string' ||
              !Array.isArray(k['profiles']) || !Array.isArray(k['templates']) || !Array.isArray(k['plugins']),
          )
        ) {
          throw new CliError('skills kits endpoint returned an invalid response (expected { kits: [...] })', 'invalid_response')
        }
      },
      'skills.kits_export': (raw) => {
        if (
          !isPlainObject(raw) || !isPlainObject(raw['files']) || Object.values(raw['files']).some((v) => typeof v !== 'string') ||
          typeof raw['totalBytes'] !== 'number' || !Number.isInteger(raw['totalBytes']) || raw['totalBytes'] < 0 ||
          !Array.isArray(raw['warnings']) || raw['warnings'].some((w) => typeof w !== 'string')
        ) {
          throw new CliError('skills export-kit endpoint returned an invalid response', 'invalid_response')
        }
      },
    },
    formatHuman: {
      'skills.read': (ctx, res) => printPlainText(ctx, (res as { text: string }).text),
      'skills.kits_status': (ctx, raw) => {
        const { kits } = raw as SkillKitsStatusResponse
        if (kits.length === 0) printText(ctx.io, 'No companion skill kits found.')
        else for (const kit of kits) printText(ctx.io, formatKitSummaryLine(kit))
      },
    },
    formatResult: {
      'skills.kits_export': async (ctx, raw, input) => {
        const targetDir = resolve(ctx.cwd, ctx.positionals[0]!)
        const exported = raw as SkillKitExportResult
        const files = await writeExportedKitFilesAtomically(targetDir, exported.files)
        if (ctx.json) {
          return printResult(ctx, { outDir: targetDir, skillId: input['skillId'], files, fileCount: files.length, totalBytes: exported.totalBytes, warnings: exported.warnings })
        }
        printText(ctx.io, `Exported skill kit '${String(input['skillId'])}' to ${targetDir} (${files.length} files, ${exported.totalBytes} bytes)`)
        for (const warning of exported.warnings) printText(ctx.io, `warning: ${warning}`)
      },
    },
    customHandlers: {
      'skills list': {
        description: 'List available skills: Hub global catalog (GET /api/skills); --current or --node [--cwd] scope to a node and optional workspace',
        flags: [{ name: 'q', type: 'string', help: 'filter skills by case-insensitive keywords' }, ...SKILL_SCOPE_FLAGS],
        async run(ctx: CommandContext) {
          assertNoExtraPositionals(ctx.positionals, 0)
          const q = flagValue<string>(ctx.flags, 'q')
          if (q !== undefined && q.trim() === '') throw new CliError('--q must be a non-empty string', 'invalid_flag_value')
          const hub = await ctx.hub()
          const scope = await resolveSkillScope(ctx.flags, ctx.env, hub)
          if (!scope) return printResult(ctx, await requestCoreRoute<SkillSummary[]>(hub, 'skills.list', q !== undefined ? { q } : {}))
          const result = assertResponseSchema<SkillCatalogResult>(
            CATALOG_OP.outputSchema,
            await requestCoreRoute(hub, 'skills.catalog', { ...scope, ...(q !== undefined ? { q } : {}) }),
            'scoped skill catalog endpoint returned an invalid response',
          )
          if (ctx.json) return printResult(ctx, result)
          printText(ctx.io, result.cwd !== undefined ? `scope: node=${result.nodeId} cwd=${result.cwd}` : `scope: node=${result.nodeId}`)
          printResult(ctx, result.skills)
          if (result.shadowedNodeSkillIds.length > 0) printText(ctx.io, `node skills shadowed by same-name Hub/agents versions: ${result.shadowedNodeSkillIds.join(', ')}`)
          if (result.nodeUnavailable !== undefined) printText(ctx.io, `node skill library unavailable: ${result.nodeUnavailable}`)
        },
      },
    },
  })
}
