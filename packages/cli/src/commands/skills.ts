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
 * `skills kits` / `skills kits-record` / `skills export-kit` are static commands like the rest of the table;
 * their Hub-side implementation is the `builtin:skill-kits` plugin behind the `core:skills.kits_*` actions, so
 * while that plugin is disabled the Hub rejects them with `409 plugin_disabled` (reported verbatim, never faked).
 * Static help stays offline by design; availability is enforced at invocation by the Hub's action catalog.
 */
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
  readLocalTextFile,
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
    body['skillMd'] = await readLocalTextFile('skill-md-file', skillMdFile, ctx.cwd, ctx.env)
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

const PLUGIN_EXPORT_MODE_SET: ReadonlySet<string> = new Set(SKILL_KIT_PLUGIN_MODES)

function parseSkillKitsStatusResponse(raw: unknown): SkillKitsStatusResponse {
  if (!isPlainObject(raw) || !Array.isArray(raw['kits'])) {
    throw new CliError('skills kits endpoint returned an invalid response (expected { kits: [...] })', 'invalid_response')
  }
  for (const item of raw['kits']) {
    if (
      !isPlainObject(item) ||
      typeof item['skillId'] !== 'string' ||
      typeof item['status'] !== 'string' ||
      !Array.isArray(item['profiles']) ||
      !Array.isArray(item['templates']) ||
      !Array.isArray(item['plugins'])
    ) {
      throw new CliError(
        'skills kits endpoint returned an invalid kit entry (expected { skillId, status, profiles, templates, plugins })',
        'invalid_response',
      )
    }
  }
  return raw as unknown as SkillKitsStatusResponse
}

function parseSkillKitExportResult(raw: unknown): SkillKitExportResult {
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
  return {
    files: files as Record<string, string>,
    totalBytes,
    warnings: warnings as string[],
  }
}

/**
 * Parse `--plugin <id[:bundle|source|reference][=remoteSource]>`:
 * - `my-plugin` -> `{ id: 'my-plugin', mode: 'bundle' }`
 * - `my-plugin:source` -> `{ id: 'my-plugin', mode: 'source' }`
 * - `my-plugin:reference=npm:my-plugin@1.0.0` -> `{ id: 'my-plugin', mode: 'reference', source: 'npm:my-plugin@1.0.0' }`
 */
function parseExportPluginFlag(spec: string): SkillKitExportPluginInput {
  const trimmed = spec.trim()
  if (trimmed === '') {
    throw new CliError('--plugin expects <id[:bundle|source|reference][=source]>, got empty string', 'invalid_flag_value')
  }
  const eqIndex = trimmed.indexOf('=')
  const head = eqIndex >= 0 ? trimmed.slice(0, eqIndex).trim() : trimmed
  const explicitSource = eqIndex >= 0 ? trimmed.slice(eqIndex + 1).trim() : undefined
  if (eqIndex >= 0 && (explicitSource === undefined || explicitSource === '')) {
    throw new CliError(`--plugin "${spec}" has an empty remote source after "="`, 'invalid_flag_value')
  }

  let id: string
  let mode: SkillKitPluginExportMode
  const lastColon = head.lastIndexOf(':')
  if (lastColon === -1) {
    id = head
    mode = 'bundle'
  } else {
    id = head.slice(0, lastColon).trim()
    const rawMode = head.slice(lastColon + 1).trim()
    if (!PLUGIN_EXPORT_MODE_SET.has(rawMode)) {
      throw new CliError(
        `--plugin "${spec}" has unsupported export mode "${rawMode}" (expected bundle | source | reference)`,
        'invalid_flag_value',
      )
    }
    mode = rawMode as SkillKitPluginExportMode
  }

  if (id === '') {
    throw new CliError(`--plugin "${spec}" is missing plugin id`, 'invalid_flag_value')
  }
  if (explicitSource !== undefined && mode !== 'reference') {
    throw new CliError(
      `--plugin "${spec}" specifies "=source", which is only valid with ":reference" mode`,
      'invalid_flag_value',
    )
  }
  return {
    id,
    mode,
    ...(explicitSource !== undefined ? { source: explicitSource } : {}),
  }
}

function isWithinDir(child: string, parent: string): boolean {
  if (child === parent) return true
  return child.startsWith(parent + sep)
}

function assertSafeLocalOutDir(targetDir: string): void {
  if (dirname(targetDir) === targetDir) {
    throw new CliError(`refusing to export skill kit directly into filesystem root: ${targetDir}`, 'invalid_target_dir')
  }
  let st: Stats | undefined
  try {
    st = lstatSync(targetDir)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
  if (st !== undefined) {
    if (st.isSymbolicLink()) {
      throw new CliError(`target directory "${targetDir}" is a symlink; refusing to write exported kit`, 'invalid_target_dir')
    }
    if (!st.isDirectory()) {
      throw new CliError(`target path "${targetDir}" exists and is not a directory`, 'invalid_target_dir')
    }
  }
}

async function writeExportedKitFilesAtomically(
  targetDir: string,
  files: Readonly<Record<string, string>>,
): Promise<string[]> {
  assertSafeLocalOutDir(targetDir)

  // Validate every relative path and check for path collisions before touching disk.
  const entries: Array<{ rel: string; content: string }> = []
  const seen = new Set<string>()
  for (const [rawRel, content] of Object.entries(files)) {
    let rel: string
    try {
      rel = assertSafeSkillRelativePath(rawRel)
    } catch (err) {
      throw new CliError(
        `Hub returned unsafe relative file path "${rawRel}": ${err instanceof Error ? err.message : String(err)}`,
        'invalid_response',
      )
    }
    if (seen.has(rel)) {
      throw new CliError(`Hub returned duplicate file path "${rel}"`, 'invalid_response')
    }
    seen.add(rel)
    entries.push({ rel, content })
  }
  entries.sort((a, b) => compareCodeUnit(a.rel, b.rel))
  for (let i = 1; i < entries.length; i++) {
    const prev = entries[i - 1]!.rel
    const curr = entries[i]!.rel
    if (curr.startsWith(`${prev}/`)) {
      throw new CliError(
        `Hub returned conflicting exported paths "${prev}" and "${curr}"`,
        'invalid_response',
      )
    }
  }

  mkdirSync(targetDir, { recursive: true })
  const rootReal = realpathSync(targetDir)

  // Verify no existing directory segments or target files inside targetDir are symlinks before writing.
  for (const { rel } of entries) {
    const segs = rel.split('/')
    let current = targetDir
    for (let i = 0; i < segs.length; i++) {
      current = join(current, segs[i]!)
      let st: Stats | undefined
      try {
        st = lstatSync(current)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      }
      if (st === undefined) break
      if (st.isSymbolicLink()) {
        throw new CliError(
          `refusing to write through symlink at "${rel}" inside "${targetDir}"`,
          'invalid_target_dir',
        )
      }
      const isLast = i === segs.length - 1
      if (isLast && !st.isFile()) {
        throw new CliError(
          `existing path "${rel}" inside "${targetDir}" is not a regular file`,
          'invalid_target_dir',
        )
      }
      if (!isLast && !st.isDirectory()) {
        throw new CliError(
          `existing parent path "${segs.slice(0, i + 1).join('/')}" inside "${targetDir}" is not a directory`,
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
    if (!isWithinDir(parentReal, rootReal)) {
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
  const parts: string[] = []
  if (kit.profiles.length > 0) {
    parts.push(`profiles=${kit.profiles.map((p) => `${p.id}:${p.status}`).join(',')}`)
  }
  if (kit.templates.length > 0) {
    parts.push(`templates=${kit.templates.map((t) => `${t.id}:${t.status}`).join(',')}`)
  }
  if (kit.plugins.length > 0) {
    parts.push(`plugins=${kit.plugins.map((p) => `${p.id}:${p.status}${p.contentChanged ? '(changed)' : ''}`).join(',')}`)
  }
  return `${kit.skillId}${ver}${src}: ${kit.status}${parts.length > 0 ? ` (${parts.join(' | ')})` : ''}`
}

const SKILL_KITS_RECORD_FLAGS: readonly FlagSpec[] = [
  { name: 'input', type: 'json', help: 'Raw JSON body for POST /api/skills/kits/:id/record; semantic flags merge on top' },
  { name: 'remove', type: 'boolean', help: 'remove the recorded baseline entry for this kit from kits-state.json' },
  { name: 'profile', type: 'string', repeated: true, help: 'explicitly record only the specified profile ID(s) (repeatable)' },
  { name: 'template', type: 'string', repeated: true, help: 'explicitly record only the specified template ID(s) (repeatable)' },
  { name: 'plugin', type: 'string', repeated: true, help: 'explicitly record only the specified plugin ID(s) (repeatable)' },
  ...SKILL_SCOPE_FLAGS,
]

const SKILL_EXPORT_KIT_FLAGS: readonly FlagSpec[] = [
  { name: 'input', type: 'json', help: 'Raw JSON body for POST /api/skills/kits/export; semantic flags merge on top' },
  { name: 'skill-id', type: 'string', help: 'exported skill ID (defaults to basename of <outDir>)' },
  { name: 'name', type: 'string', help: 'display name written into generated SKILL.md frontmatter' },
  { name: 'description', type: 'string', help: 'description written into generated SKILL.md frontmatter' },
  { name: 'version', type: 'string', help: 'optional version hint written into helmx/kit.json' },
  { name: 'profile', type: 'string', repeated: true, help: 'profile ID to export (repeatable)' },
  { name: 'template', type: 'string', repeated: true, help: 'global prompt template ID to export (repeatable)' },
  {
    name: 'plugin',
    type: 'string',
    repeated: true,
    help: 'external plugin to export as <id[:bundle|source|reference][=remoteSource]> (default mode: bundle; repeatable)',
  },
  { name: 'with-skills', type: 'boolean', help: 'include non-managed custom skills referenced by exported profiles' },
  {
    name: 'allow-suspected-secrets',
    type: 'boolean',
    help: 'allow heuristic suspected secret patterns after human review (never bypasses registered SecretStash red line)',
  },
]

async function runSkillsKits(ctx: CommandContext): Promise<void> {
  assertNoExtraPositionals(ctx.positionals, 0)
  const hub = await ctx.hub()
  const scope = await resolveSkillScope(ctx.flags, ctx.env, hub)
  const params = new URLSearchParams()
  if (scope !== undefined) {
    params.set('nodeId', scope.nodeId)
    if (scope.cwd !== undefined) params.set('cwd', scope.cwd)
  }
  const qs = params.toString()
  const res = parseSkillKitsStatusResponse(await hub.get(`/api/skills/kits${qs !== '' ? `?${qs}` : ''}`))
  if (ctx.json) {
    printResult(ctx, res)
    return
  }
  if (res.kits.length === 0) {
    printText(ctx.io, 'No companion skill kits found.')
    return
  }
  for (const kit of res.kits) {
    printText(ctx.io, formatKitSummaryLine(kit))
  }
}

async function runSkillsKitsRecord(ctx: CommandContext): Promise<void> {
  const id = requirePositional(ctx.positionals, 0, 'id')
  assertNoExtraPositionals(ctx.positionals, 1)
  const hub = await ctx.hub()
  const scope = await resolveSkillScope(ctx.flags, ctx.env, hub)

  const body: Record<string, unknown> = ctx.flags.has('input')
    ? coerceMetaFlag(ctx.flags.get('input'), 'input')
    : {}

  if (scope !== undefined) {
    body['nodeId'] = scope.nodeId
    if (scope.cwd !== undefined) body['cwd'] = scope.cwd
  }
  if (ctx.flags.get('remove') === true) {
    body['remove'] = true
  }
  const profiles = (ctx.flags.get('profile') as string[] | undefined) ?? []
  if (profiles.length > 0) body['profiles'] = profiles
  const templates = (ctx.flags.get('template') as string[] | undefined) ?? []
  if (templates.length > 0) body['templates'] = templates
  const plugins = (ctx.flags.get('plugin') as string[] | undefined) ?? []
  if (plugins.length > 0) body['plugins'] = plugins

  const res = await hub.post(`/api/skills/kits/${encodeURIComponent(id)}/record`, body)
  printResult(ctx, res)
}

async function runSkillsExportKit(ctx: CommandContext): Promise<void> {
  const outDirRaw = requirePositional(ctx.positionals, 0, 'outDir')
  assertNoExtraPositionals(ctx.positionals, 1)
  const targetDir = resolve(ctx.cwd, outDirRaw)
  assertSafeLocalOutDir(targetDir)

  const body: Record<string, unknown> = ctx.flags.has('input')
    ? coerceMetaFlag(ctx.flags.get('input'), 'input')
    : {}

  const skillIdFlag = flagValue<string>(ctx.flags, 'skill-id')
  if (skillIdFlag !== undefined) {
    body['skillId'] = skillIdFlag
  } else if (body['skillId'] === undefined) {
    body['skillId'] = basename(targetDir)
  }
  if (typeof body['skillId'] !== 'string') {
    throw new CliError('skillId must be a valid skill identifier string', 'invalid_flag_value')
  }
  try {
    assertSkillId(body['skillId'])
  } catch (err) {
    throw new CliError(
      `invalid skillId "${body['skillId']}" (pass --skill-id <valid-id>): ${err instanceof Error ? err.message : String(err)}`,
      'invalid_flag_value',
    )
  }

  const nameFlag = flagValue<string>(ctx.flags, 'name')
  if (nameFlag !== undefined) body['name'] = nameFlag
  const descriptionFlag = flagValue<string>(ctx.flags, 'description')
  if (descriptionFlag !== undefined) body['description'] = descriptionFlag
  const versionFlag = flagValue<string>(ctx.flags, 'version')
  if (versionFlag !== undefined) body['version'] = versionFlag

  const profiles = (ctx.flags.get('profile') as string[] | undefined) ?? []
  if (profiles.length > 0) body['profiles'] = profiles
  const templates = (ctx.flags.get('template') as string[] | undefined) ?? []
  if (templates.length > 0) body['templates'] = templates

  const pluginFlags = (ctx.flags.get('plugin') as string[] | undefined) ?? []
  if (pluginFlags.length > 0) {
    body['plugins'] = pluginFlags.map(parseExportPluginFlag)
  }
  if (ctx.flags.get('with-skills') === true) {
    body['includeReferencedSkills'] = true
  }
  if (ctx.flags.get('allow-suspected-secrets') === true) {
    body['allowSuspectedSecrets'] = true
  }

  const hub = await ctx.hub()
  const exported = parseSkillKitExportResult(await hub.post('/api/skills/kits/export', body))
  const writtenFiles = await writeExportedKitFilesAtomically(targetDir, exported.files)

  if (ctx.json) {
    printResult(ctx, {
      outDir: targetDir,
      skillId: body['skillId'],
      files: writtenFiles,
      fileCount: writtenFiles.length,
      totalBytes: exported.totalBytes,
      warnings: exported.warnings,
    })
    return
  }
  printText(ctx.io, `Exported skill kit '${body['skillId']}' to ${targetDir} (${writtenFiles.length} files, ${exported.totalBytes} bytes)`)
  for (const warning of exported.warnings) {
    printText(ctx.io, `warning: ${warning}`)
  }
}

export function skillsCommands(): CommandSpec[] {
  return commandsFromOperations(SKILL_CORE_OPERATIONS, {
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
          if (q !== undefined && q.trim() === '') {
            throw new CliError('--q must be a non-empty string', 'invalid_flag_value')
          }
          const hub = await ctx.hub()
          const scope = await resolveSkillScope(ctx.flags, ctx.env, hub)
          if (scope === undefined) {
            const qs = q !== undefined ? `?q=${encodeURIComponent(q)}` : ''
            printResult(ctx, await hub.get<SkillSummary[]>(`/api/skills${qs}`))
            return
          }
          const params = new URLSearchParams({ nodeId: scope.nodeId })
          if (scope.cwd !== undefined) params.set('cwd', scope.cwd)
          if (q !== undefined) params.set('q', q)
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

      'skills kits': {
        description:
          'Inspect discovered companion skill kits (helmx/kit.json) and their baseline reconciliation diffs (GET /api/skills/kits)',
        flags: SKILL_SCOPE_FLAGS,
        run: runSkillsKits,
      },

      'skills kits-record': {
        description:
          'Verify disk state and record synchronized companion skill kit baselines into kits-state.json (POST /api/skills/kits/:id/record)',
        flags: SKILL_KITS_RECORD_FLAGS,
        positional: '<id>',
        run: runSkillsKitsRecord,
      },

      'skills export-kit': {
        description:
          'Export sanitized local profiles, global templates, and plugins (bundle/source/reference) into a local Skill directory (POST /api/skills/kits/export)',
        flags: SKILL_EXPORT_KIT_FLAGS,
        positional: '<outDir>',
        run: runSkillsExportKit,
      },
    },
  })
}
