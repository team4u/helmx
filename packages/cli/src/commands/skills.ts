/**
 * Skills commands: skills list / read / save / delete / kits / kits-record / export-kit.
 *
 * Scope model (node + optional workspace cwd):
 * - No flags: Hub global catalog semantics (GET /api/skills).
 * - --current: resolves the conversation's real (nodeId, cwd) from Hub — never guesses a local cwd
 *   and never combines with explicit --node/--cwd (one scope per call).
 * - --node <id> [--cwd <dir>]: explicit node (alone = Hub + node machine skills; optional --cwd adds
 *   workspace .helmx/skills); --cwd requires --node.
 *
 * `skills kits` / `skills kits-record` / `skills export-kit` delegate Hub-side policy to `builtin:skill-kits`;
 * while disabled, Hub rejects with `409 plugin_disabled` (reported verbatim, never faked).
 */
import { lstatSync, mkdirSync, realpathSync, type Stats } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { atomicWriteFile } from '@helmx/env-io'
import {
  assertSafeSkillRelativePath,
  assertSkillId,
  compareCodeUnit,
  isPlainObject,
  s,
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

const NON_EMPTY = s.string({ pattern: '\\S' })
const SKILL_CATALOG_SCHEMA = s.object(
  {
    nodeId: NON_EMPTY,
    cwd: s.optional(NON_EMPTY),
    skills: s.array(
      s.object({ id: s.string(), name: s.string(), references: s.array(s.unknown()) }, { additionalProperties: true }),
    ),
    shadowedNodeSkillIds: s.array(s.string()),
    nodeUnavailable: s.optional(s.string()),
  },
  { additionalProperties: true },
)
const SKILL_KITS_STATUS_SCHEMA = s.object(
  {
    kits: s.array(
      s.object(
        {
          skillId: s.string(),
          status: s.string(),
          profiles: s.array(s.unknown()),
          templates: s.array(s.unknown()),
          plugins: s.array(s.unknown()),
        },
        { additionalProperties: true },
      ),
    ),
  },
  { additionalProperties: true },
)
const SKILL_READ_SCHEMA = s.object({ text: s.string() }, { additionalProperties: true })
const PLUGIN_EXPORT_MODE_SET: ReadonlySet<string> = new Set(SKILL_KIT_PLUGIN_MODES)

const SKILL_SCOPE_FLAGS: readonly FlagSpec[] = [
  {
    name: 'current',
    type: 'boolean',
    help: 'scope to the current conversation workspace (reads HELMX_CONVERSATION_ID and resolves its nodeId/cwd first)',
  },
  {
    name: 'node',
    type: 'string',
    help: 'explicit target node id (alone = Hub + node machine skills; optional --cwd adds workspace .helmx/skills; mutually exclusive with --current)',
  },
  {
    name: 'cwd',
    type: 'string',
    help: 'optional workspace directory on --node (requires --node; mutually exclusive with --current)',
  },
]

function validateReferencesMap(raw: unknown, flagLabel: string): Record<string, string> {
  if (!isPlainObject(raw)) {
    throw new CliError(`${flagLabel} must be a JSON object mapping relative paths to string contents`, 'invalid_flag_value')
  }
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== 'string') throw new CliError(`${flagLabel}["${key}"] must be a string`, 'invalid_flag_value')
    out[key] = value
  }
  return out
}

function validateSkillKitExportResponse(raw: unknown): void {
  if (!isPlainObject(raw)) {
    throw new CliError('skills export-kit endpoint returned an invalid response (expected an object)', 'invalid_response')
  }
  const files = raw['files']
  if (!isPlainObject(files) || Object.values(files).some((v) => typeof v !== 'string')) {
    throw new CliError(
      'skills export-kit endpoint returned an invalid response (expected files mapping relative paths to strings)',
      'invalid_response',
    )
  }
  const totalBytes = raw['totalBytes']
  if (typeof totalBytes !== 'number' || !Number.isInteger(totalBytes) || totalBytes < 0) {
    throw new CliError(
      'skills export-kit endpoint returned an invalid response (expected non-negative integer totalBytes)',
      'invalid_response',
    )
  }
  const warnings = raw['warnings']
  if (!Array.isArray(warnings) || warnings.some((w) => typeof w !== 'string')) {
    throw new CliError(
      'skills export-kit endpoint returned an invalid response (expected warnings string array)',
      'invalid_response',
    )
  }
}

async function resolveSkillScope(
  flags: Map<string, unknown>,
  env: NodeJS.ProcessEnv,
  hub: HubClient,
): Promise<SkillScope | undefined> {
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
    const detail = await requestCoreRoute<Record<string, unknown>>(hub, 'conversations.get', { conversationId, limit: 1 })
    if (!isPlainObject(detail)) {
      throw new CliError(
        `conversation ${conversationId} returned an invalid response (expected a detail object)`,
        'invalid_response',
      )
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
    return { nodeId: convNodeId || 'local', cwd: convCwd }
  }
  return nodeId !== undefined ? (cwd !== undefined ? { nodeId, cwd } : { nodeId }) : undefined
}

function parseExportPluginFlag(spec: string): SkillKitExportPluginInput {
  const trimmed = spec.trim()
  if (trimmed === '') {
    throw new CliError('--plugin expects <id[:bundle|source|reference][=source]>, got empty string', 'invalid_flag_value')
  }
  const eq = trimmed.indexOf('=')
  const head = (eq >= 0 ? trimmed.slice(0, eq) : trimmed).trim()
  const explicitSource = eq >= 0 ? trimmed.slice(eq + 1).trim() : undefined
  if (eq >= 0 && !explicitSource) {
    throw new CliError(`--plugin "${spec}" has an empty remote source after "="`, 'invalid_flag_value')
  }
  const lastColon = head.lastIndexOf(':')
  const id = (lastColon === -1 ? head : head.slice(0, lastColon)).trim()
  const rawMode = lastColon === -1 ? 'bundle' : head.slice(lastColon + 1).trim()
  if (!PLUGIN_EXPORT_MODE_SET.has(rawMode)) {
    throw new CliError(
      `--plugin "${spec}" has unsupported export mode "${rawMode}" (expected bundle | source | reference)`,
      'invalid_flag_value',
    )
  }
  if (id === '') throw new CliError(`--plugin "${spec}" is missing plugin id`, 'invalid_flag_value')
  const mode = rawMode as SkillKitPluginExportMode
  if (explicitSource !== undefined && mode !== 'reference') {
    throw new CliError(
      `--plugin "${spec}" specifies "=source", which is only valid with ":reference" mode`,
      'invalid_flag_value',
    )
  }
  return { id, mode, ...(explicitSource !== undefined ? { source: explicitSource } : {}) }
}

function lstatOptional(p: string): Stats | undefined {
  try {
    return lstatSync(p)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw err
  }
}

function assertSafeLocalOutDir(targetDir: string): void {
  if (dirname(targetDir) === targetDir) {
    throw new CliError(`refusing to export skill kit directly into filesystem root: ${targetDir}`, 'invalid_target_dir')
  }
  const st = lstatOptional(targetDir)
  if (st?.isSymbolicLink()) {
    throw new CliError(`target directory "${targetDir}" is a symlink; refusing to write exported kit`, 'invalid_target_dir')
  }
  if (st !== undefined && !st.isDirectory()) {
    throw new CliError(`target path "${targetDir}" exists and is not a directory`, 'invalid_target_dir')
  }
}

async function writeExportedKitFilesAtomically(
  targetDir: string,
  files: Readonly<Record<string, string>>,
): Promise<string[]> {
  assertSafeLocalOutDir(targetDir)
  const seen = new Set<string>()
  const entries = Object.entries(files)
    .map(([rawRel, content]) => {
      let rel: string
      try {
        rel = assertSafeSkillRelativePath(rawRel)
      } catch (err) {
        throw new CliError(`Hub returned unsafe relative file path "${rawRel}": ${errMessage(err)}`, 'invalid_response')
      }
      if (seen.has(rel)) throw new CliError(`Hub returned duplicate file path "${rel}"`, 'invalid_response')
      seen.add(rel)
      return { rel, content }
    })
    .sort((a, b) => compareCodeUnit(a.rel, b.rel))

  for (let i = 1; i < entries.length; i++) {
    const prev = entries[i - 1]!.rel
    const curr = entries[i]!.rel
    if (curr.startsWith(`${prev}/`)) {
      throw new CliError(`Hub returned conflicting exported paths "${prev}" and "${curr}"`, 'invalid_response')
    }
  }
  mkdirSync(targetDir, { recursive: true })
  const rootReal = realpathSync(targetDir)
  for (const { rel } of entries) {
    const segs = rel.split('/')
    let current = targetDir
    for (let i = 0; i < segs.length; i++) {
      current = join(current, segs[i]!)
      const st = lstatOptional(current)
      if (st === undefined) break
      if (st.isSymbolicLink()) {
        throw new CliError(`refusing to write through symlink at "${rel}" inside "${targetDir}"`, 'invalid_target_dir')
      }
      const isLast = i === segs.length - 1
      if (isLast && !st.isFile()) {
        throw new CliError(`existing path "${rel}" inside "${targetDir}" is not a regular file`, 'invalid_target_dir')
      }
      if (!isLast && !st.isDirectory()) {
        const parentRel = segs.slice(0, i + 1).join('/')
        throw new CliError(
          `existing parent path "${parentRel}" inside "${targetDir}" is not a directory`,
          'invalid_target_dir',
        )
      }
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
  if (kit.status === 'invalid_manifest') {
    return `${kit.skillId}${src}: invalid_manifest (${kit.error ?? 'manifest error'})`
  }
  const parts = [
    ...(kit.profiles.length > 0 ? [`profiles=${kit.profiles.map((p) => `${p.id}:${p.status}`).join(',')}`] : []),
    ...(kit.templates.length > 0 ? [`templates=${kit.templates.map((t) => `${t.id}:${t.status}`).join(',')}`] : []),
    ...(kit.plugins.length > 0
      ? [`plugins=${kit.plugins.map((p) => `${p.id}:${p.status}${p.contentChanged ? '(changed)' : ''}`).join(',')}`]
      : []),
  ]
  return `${kit.skillId}${ver}${src}: ${kit.status}${parts.length > 0 ? ` (${parts.join(' | ')})` : ''}`
}

export function skillsCommands(): CommandSpec[] {
  return commandsFromOperations(SKILL_CORE_OPERATIONS, {
    description: {
      'skills.read':
        'Read a skill document (GET /api/skills/:id[?path=&nodeId=&cwd=]; defaults to SKILL.md); --current or --node [--cwd] read from a node and optional workspace',
      'skills.save':
        'Create or update a Hub custom skill bundle (PUT /api/skills/:id; writes <dataDir>/skills/<id>/SKILL.md and optional relative reference files)',
      'skills.kits_status':
        'Inspect discovered companion skill kits (helmx/kit.json) and their baseline reconciliation diffs (GET /api/skills/kits)',
      'skills.kits_record':
        'Verify disk state and record synchronized companion skill kit baselines into kits-state.json (POST /api/skills/kits/:id/record)',
      'skills.kits_export':
        'Export sanitized local profiles, global templates, and plugins (bundle/source/reference) into a local Skill directory (POST /api/skills/kits/export)',
    },
    positional: { 'skills.kits_export': '<outDir>' },
    flagAliases: {
      'skills.read': { nodeId: 'node' },
      'skills.kits_status': { nodeId: 'node' },
      'skills.kits_record': { nodeId: 'node', profiles: 'profile', templates: 'template', plugins: 'plugin' },
      'skills.kits_export': {
        profiles: 'profile',
        templates: 'template',
        plugins: 'plugin',
        includeReferencedSkills: 'with-skills',
      },
    },
    extraFlags: {
      'skills.read': SKILL_SCOPE_FLAGS,
      'skills.save': [
        { name: 'input', type: 'json', help: 'Skill bundle JSON ({ skillMd, references? }); semantic flags merge on top' },
        {
          name: 'skill-md',
          type: 'string',
          required: false,
          help: 'full UTF-8 SKILL.md document text (mutually exclusive with --skill-md-file)',
        },
        {
          name: 'skill-md-file',
          type: 'string',
          help: 'read SKILL.md text from a local UTF-8 file (mutually exclusive with --skill-md)',
        },
        {
          name: 'reference-file',
          type: 'string',
          repeated: true,
          help: 'load a reference file from disk as <relPath>=<localPath> (repeatable; merges into references)',
        },
      ],
      'skills.kits_status': SKILL_SCOPE_FLAGS,
      'skills.kits_record': [
        { name: 'input', type: 'json', help: 'Raw JSON body for POST /api/skills/kits/:id/record; semantic flags merge on top' },
        { name: 'profile', type: 'string', repeated: true, help: 'explicitly record only the specified profile ID(s) (repeatable)' },
        { name: 'template', type: 'string', repeated: true, help: 'explicitly record only the specified template ID(s) (repeatable)' },
        { name: 'plugin', type: 'string', repeated: true, help: 'explicitly record only the specified plugin ID(s) (repeatable)' },
        ...SKILL_SCOPE_FLAGS,
      ],
      'skills.kits_export': [
        { name: 'input', type: 'json', help: 'Raw JSON body for POST /api/skills/kits/export; semantic flags merge on top' },
        { name: 'skill-id', type: 'string', required: false, help: 'exported skill ID (defaults to basename of <outDir>)' },
        { name: 'profile', type: 'string', repeated: true, help: 'profile ID to export (repeatable)' },
        { name: 'template', type: 'string', repeated: true, help: 'global prompt template ID to export (repeatable)' },
        {
          name: 'plugin',
          type: 'string',
          repeated: true,
          help: 'external plugin to export as <id[:bundle|source|reference][=remoteSource]> (default mode: bundle; repeatable)',
        },
      ],
    },
    flagHelp: {
      'skills.read': { path: "relative path to a file within the skill directory, e.g. 'references/xxx.md'" },
      'skills.save': {
        references: 'JSON object mapping relative paths (e.g. references/guide.md) to UTF-8 text ({} clears existing references)',
      },
      'skills.kits_record': { remove: 'remove the recorded baseline entry for this kit from kits-state.json' },
      'skills.kits_export': {
        name: 'display name written into generated SKILL.md frontmatter',
        description: 'description written into generated SKILL.md frontmatter',
        version: 'optional version hint written into helmx/kit.json',
        'with-skills': 'include non-managed custom skills referenced by exported profiles',
        'allow-suspected-secrets':
          'allow heuristic suspected secret patterns after human review (never bypasses registered SecretStash red line)',
      },
    },
    flagOrder: {
      'skills.read': ['path', 'current', 'node', 'cwd'],
      'skills.save': ['input', 'skill-md', 'skill-md-file', 'references', 'reference-file'],
      'skills.kits_status': ['current', 'node', 'cwd'],
      'skills.kits_record': ['input', 'remove', 'profile', 'template', 'plugin', 'current', 'node', 'cwd'],
      'skills.kits_export': [
        'input',
        'skill-id',
        'name',
        'description',
        'version',
        'profile',
        'template',
        'plugin',
        'with-skills',
        'allow-suspected-secrets',
      ],
    },
    parsePositionals: {
      'skills.kits_export': (_input, ctx) => {
        const outDirRaw = requirePositional(ctx.positionals, 0, 'outDir')
        assertNoExtraPositionals(ctx.positionals, 1)
        assertSafeLocalOutDir(resolve(ctx.cwd, outDirRaw))
      },
    },
    skipSchemaValidation: new Set([
      'skills.read',
      'skills.save',
      'skills.kits_status',
      'skills.kits_record',
      'skills.kits_export',
    ]),
    validateInput: {
      'skills.read': async (input, ctx) => ({
        id: input['id'],
        ...(input['path'] !== undefined ? { path: input['path'] } : {}),
        ...((await resolveSkillScope(ctx.flags, ctx.env, await ctx.hub())) ?? {}),
      }),
      'skills.save': async (input, ctx) => {
        const inline = flagValue<string>(ctx.flags, 'skill-md')
        const file = flagValue<string>(ctx.flags, 'skill-md-file')
        if (inline !== undefined && file !== undefined) {
          throw new CliError('--skill-md and --skill-md-file are mutually exclusive', 'conflicting_flags')
        }
        const body = readInputBaseObject(ctx.flags)
        if (body['references'] !== undefined) {
          body['references'] = validateReferencesMap(body['references'], '--input.references')
        }
        if (inline !== undefined) body['skillMd'] = inline
        else if (file !== undefined) body['skillMd'] = await readLocalTextFile('skill-md-file', file, ctx.cwd, ctx.env)
        if (ctx.flags.has('references')) {
          body['references'] = validateReferencesMap(ctx.flags.get('references'), '--references')
        }
        const refFiles = repeatedValues(ctx.flags, 'reference-file')
        if (refFiles.length > 0) {
          const merged: Record<string, string> = { ...((body['references'] as Record<string, string> | undefined) ?? {}) }
          for (const spec of refFiles) {
            const eq = spec.indexOf('=')
            if (eq <= 0 || eq === spec.length - 1) {
              throw new CliError(`--reference-file expects <relPath>=<localPath>, got "${spec}"`, 'invalid_flag_value')
            }
            const relPath = spec.slice(0, eq).trim()
            const localPath = spec.slice(eq + 1).trim()
            if (relPath === '' || localPath === '') {
              throw new CliError(
                `--reference-file expects non-empty <relPath>=<localPath>, got "${spec}"`,
                'invalid_flag_value',
              )
            }
            merged[relPath] = await readLocalTextFile('reference-file', localPath, ctx.cwd, ctx.env)
          }
          body['references'] = merged
        }
        if (typeof body['skillMd'] !== 'string' || body['skillMd'].trim() === '') {
          throw new CliError(
            'missing required SKILL.md content: pass --skill-md, --skill-md-file, or --input',
            'missing_required_flag',
          )
        }
        return { ...body, id: input['id'] }
      },
      'skills.kits_status': async (_input, ctx) => ({
        ...((await resolveSkillScope(ctx.flags, ctx.env, await ctx.hub())) ?? {}),
      }),
      'skills.kits_record': async (input, ctx) => {
        const body = readInputBaseObject(ctx.flags)
        const scope = await resolveSkillScope(ctx.flags, ctx.env, await ctx.hub())
        if (scope !== undefined) Object.assign(body, scope)
        if (ctx.flags.get('remove') === true) body['remove'] = true
        for (const [flag, key] of [
          ['profile', 'profiles'],
          ['template', 'templates'],
          ['plugin', 'plugins'],
        ] as const) {
          const vals = repeatedValues(ctx.flags, flag)
          if (vals.length > 0) body[key] = vals
        }
        return { ...body, id: input['id'] }
      },
      'skills.kits_export': (_input, ctx) => {
        const targetDir = resolve(ctx.cwd, ctx.positionals[0]!)
        const body = readInputBaseObject(ctx.flags)
        body['skillId'] = flagValue<string>(ctx.flags, 'skill-id') ?? body['skillId'] ?? basename(targetDir)
        if (typeof body['skillId'] !== 'string') {
          throw new CliError('skillId must be a valid skill identifier string', 'invalid_flag_value')
        }
        try {
          assertSkillId(body['skillId'])
        } catch (err) {
          throw new CliError(
            `invalid skillId "${body['skillId']}" (pass --skill-id <valid-id>): ${errMessage(err)}`,
            'invalid_flag_value',
          )
        }
        for (const key of ['name', 'description', 'version'] as const) {
          const val = flagValue<string>(ctx.flags, key)
          if (val !== undefined) body[key] = val
        }
        for (const [flag, key] of [
          ['profile', 'profiles'],
          ['template', 'templates'],
        ] as const) {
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
      'skills.read': (res) =>
        assertResponseSchema(SKILL_READ_SCHEMA, res, 'Hub returned an invalid skills read response (expected { text })'),
      'skills.kits_status': (res) =>
        assertResponseSchema(
          SKILL_KITS_STATUS_SCHEMA,
          res,
          'skills kits endpoint returned an invalid response (expected { kits: [...] })',
        ),
      'skills.kits_export': validateSkillKitExportResponse,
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
          printResult(ctx, {
            outDir: targetDir,
            skillId: input['skillId'],
            files,
            fileCount: files.length,
            totalBytes: exported.totalBytes,
            warnings: exported.warnings,
          })
          return
        }
        const summary = `Exported skill kit '${String(input['skillId'])}' to ${targetDir} (${files.length} files, ${exported.totalBytes} bytes)`
        printText(ctx.io, summary)
        for (const warning of exported.warnings) printText(ctx.io, `warning: ${warning}`)
      },
    },
    customHandlers: {
      'skills list': {
        description:
          'List available skills: Hub global catalog (GET /api/skills); --current or --node [--cwd] scope to a node and optional workspace (GET /api/skills/scoped/catalog); supports --q keyword filter',
        flags: [
          {
            name: 'q',
            type: 'string',
            help: 'filter skills by case-insensitive keywords matching id, name, description, source, or managedByPlugin',
          },
          ...SKILL_SCOPE_FLAGS,
        ],
        async run(ctx: CommandContext) {
          assertNoExtraPositionals(ctx.positionals, 0)
          const q = flagValue<string>(ctx.flags, 'q')
          if (q !== undefined && q.trim() === '') throw new CliError('--q must be a non-empty string', 'invalid_flag_value')
          const hub = await ctx.hub()
          const scope = await resolveSkillScope(ctx.flags, ctx.env, hub)
          if (scope === undefined) {
            printResult(ctx, await requestCoreRoute<SkillSummary[]>(hub, 'skills.list', q !== undefined ? { q } : {}))
            return
          }
          const result = assertResponseSchema<SkillCatalogResult>(
            SKILL_CATALOG_SCHEMA,
            await requestCoreRoute(hub, 'skills.catalog', { ...scope, ...(q !== undefined ? { q } : {}) }),
            'scoped skill catalog endpoint returned an invalid response',
          )
          if (ctx.json) {
            printResult(ctx, result)
            return
          }
          printText(
            ctx.io,
            result.cwd !== undefined ? `scope: node=${result.nodeId} cwd=${result.cwd}` : `scope: node=${result.nodeId}`,
          )
          printResult(ctx, result.skills)
          if (result.shadowedNodeSkillIds.length > 0) {
            printText(
              ctx.io,
              `node skills shadowed by same-name Hub/agents versions: ${result.shadowedNodeSkillIds.join(', ')}`,
            )
          }
          if (result.nodeUnavailable !== undefined) {
            printText(ctx.io, `node skill library unavailable: ${result.nodeUnavailable}`)
          }
        },
      },
    },
  })
}
