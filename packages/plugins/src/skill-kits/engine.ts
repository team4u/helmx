/**
 * Companion Skill Kit engine (`builtin:skill-kits`): `helmx/kit.json` manifest parsing, baseline ledger
 * reconciliation (`<dataDir>/kits-state.json`), and sanitized three-mode export (`bundle` / `source` /
 * `reference`) with the two-tier secret gate (`SecretStash.containsSecret` hard block + heuristic gate).
 */
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync, type Stats } from 'node:fs'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  omitUndefined,
  DEFAULT_PROFILE_ID, GLOBAL_TEMPLATES_MAX_ITEMS, HelmxError,
  assertSafeSkillRelativePath, assertSkillId, compareCodeUnit, compileValidator, formatValidationIssues, isJsonObject,
  isValidModelTierId, isValidProfileId, parseModelTierRef, s, validateProfileInput, validatePromptTemplate,
  type CompiledSchemaValidator, type HelmxHostAssetSources, type HelmxHostProfilesPort,
  type ModelTierSpec, type PluginPackageRecord, type PluginSummary, type Profile, type ProfileStarterPrompt,
  type PromptTemplate, type SkillScopeTarget, type SkillSummary,
} from '@helmx/protocol'
import {
  SKILL_KIT_EXPORT_MAX_BYTES, SKILL_KIT_FORBIDDEN_PROFILE_FIELDS, SKILL_KIT_MANIFEST_PATH,
  SKILL_KIT_PLUGIN_MODES, SKILL_KIT_SCHEMA_VERSION,
  assertRemotePluginSource, assertSafeKitRelativePath, isValidExternalPluginId,
  type KitsStateFile, type PortableProfileSnapshot, type PortableTemplateModelPreset, type PortableTemplateSnapshot,
  type SkillKitAssetStatus, type SkillKitExportInput, type SkillKitExportPluginInput, type SkillKitExportResult,
  type SkillKitManifest, type SkillKitPluginEntry, type SkillKitPluginStatus, type SkillKitPluginStatusItem,
  type SkillKitProfileEntry, type SkillKitProfileStatusItem, type SkillKitRecordInput, type SkillKitRecordResult,
  type SkillKitStatus, type SkillKitStatusSummary, type SkillKitTemplateStatusItem, type SkillKitsStatusResponse,
  type SyncedKitPluginRecord, type SyncedKitProfileRecord, type SyncedKitState, type SyncedKitTemplateRecord,
} from './contract.js'
import { isPathWithin, nativeRealpathSync, readLocalFileBounded, sameCanonicalPath } from '@helmx/env-io'
import { errorMessageOf } from '../shared-helpers.js'
import { canAccess } from '../resource-access.js'
import { catalogRead, checkAsset, checkKit, checkTierRef, guardScope, kitExport, kitManage, type KitAccess } from './access.js'

/** Upper bound for any single companion kit file read from a skill directory. */
export const KIT_FILE_MAX_BYTES = 256 * 1024

export interface KitSyncEngineDeps extends KitAccess {
  readonly assetSources: HelmxHostAssetSources
  readonly profiles: Pick<HelmxHostProfilesPort, 'list' | 'get' | 'getSystem'>
  readonly listPlugins: () => ReadonlyArray<PluginSummary>
  readonly redact: (text: string) => string
  readonly withFileLock: <T>(path: string, fn: () => Promise<T>) => Promise<T>
  readonly atomicWriteFile: (path: string, content: string) => Promise<void>
  readonly now?: () => number
}

const FORBIDDEN_PROFILE_FIELDS: ReadonlySet<string> = new Set(SKILL_KIT_FORBIDDEN_PROFILE_FIELDS)
const PLUGIN_EXPORT_MODES: ReadonlySet<string> = new Set(SKILL_KIT_PLUGIN_MODES)
const SOURCE_EXCLUDED_DIRS = new Set(['node_modules', '.git', '.helmx', 'dist', 'dist-client', '__pycache__'])
const EMBEDDED_PLUGIN_EXCLUDED_DIRS = new Set(['node_modules', '__pycache__'])
const BUNDLE_PLUGIN_EXCLUDED_DIRS = new Set(['node_modules', '.git', '__pycache__'])
const ATTENTION_STATUSES = new Set<SkillKitAssetStatus>([
  'uninstalled', 'clean_update', 'conflict', 'unmanaged_collision', 'owned_by_other_kit',
])
const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true })
const SUSPECTED_SECRET_PATTERNS: ReadonlyArray<{ readonly kind: string; readonly regex: RegExp }> = [
  { kind: 'pem_private_key', regex: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/ },
  { kind: 'sk_token', regex: /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{3,}/ },
  { kind: 'github_token', regex: /(?<![A-Za-z0-9_-])gh[pousr]_[A-Za-z0-9_]{3,}/ },
  { kind: 'github_pat', regex: /(?<![A-Za-z0-9_-])github_pat_[A-Za-z0-9_]{3,}/ },
  { kind: 'slack_token', regex: /(?<![A-Za-z0-9_-])xox[baprs]-[A-Za-z0-9-]{3,}/ },
  { kind: 'aws_access_key', regex: /(?<![A-Za-z0-9_-])AKIA[0-9A-Z]{16}\b/ },
  { kind: 'google_api_key', regex: /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{20,}/ },
]

const isEnoent = (err: unknown): boolean => (err as NodeJS.ErrnoException).code === 'ENOENT'
const kitErr = (code: string, message: string, status: number, details?: Record<string, unknown>): HelmxError =>
  new HelmxError(code, message, status, details)
function corruptState(detail: string): never {
  throw kitErr('config_corrupt', `kits-state.json is corrupt: ${detail}`, 500)
}
class KitFileNotFoundError extends Error {
  constructor(path: string) {
    super(`file not found: ${path}`)
    this.name = 'FileNotFoundError'
  }
}
const isNotFound = (err: unknown): boolean =>
  err instanceof KitFileNotFoundError || (err instanceof HelmxError && err.code === 'not_found')

// --- Canonical JSON & portable normalization ---

/** Normalize CRLF/CR line endings to LF so cross-platform/Web edits produce identical canonical digests. */
export const normalizeKitText = (text: string): string => text.replace(/\r\n?/g, '\n')

function canonicalizeJsonValue(value: unknown): unknown {
  if (typeof value === 'string') return normalizeKitText(value)
  if (Array.isArray(value)) return value.map(canonicalizeJsonValue)
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(obj).sort(compareCodeUnit)) {
      if (obj[key] !== undefined) out[key] = canonicalizeJsonValue(obj[key])
    }
    return out
  }
  return value
}

/** Deterministic UTF-16 code-unit key-ordered JSON string with LF line endings. */
export const canonicalKitJson = (value: unknown): string => JSON.stringify(canonicalizeJsonValue(value))
/** Compute SHA-256 hex digest over canonical JSON serialization. */
export const computeKitDigest = (value: unknown): string =>
  createHash('sha256').update(canonicalKitJson(value), 'utf8').digest('hex')

function extractModelPreset({ model, thinkingLevel, modelScope }: PortableTemplateModelPreset, includeScope: boolean) {
  if (!model && !thinkingLevel) return undefined
  return omitUndefined({ model: model || undefined, thinkingLevel: thinkingLevel || undefined, modelScope: includeScope ? modelScope : undefined })
}

// Export and baseline comparison must agree on every field except model portability.
const promptFields = (prompt: ProfileStarterPrompt, starter = false) => omitUndefined({
  label: prompt.label.trim(),
  prompt: normalizeKitText(prompt.prompt),
  // pinToEmpty defaults to true; omit explicit true so UI save round-trips keep identical digests.
  pinToEmpty: starter && prompt.pinToEmpty === false ? false : undefined,
  autoSend: prompt.autoSend === true ? true : undefined,
})

const profileFields = (profile: Profile) => omitUndefined({
  name: profile.name?.trim() ? profile.name : undefined,
  tags: profile.tags?.length ? [...profile.tags] : undefined,
  // Preserve `skills` tri-state strictly: `undefined` (all enabled) !== `[]` (all disabled).
  skills: profile.skills !== undefined ? [...profile.skills] : undefined,
  restrictToCwd: profile.restrictToCwd === true ? true : undefined,
})

const toPortableProfileSnapshot = (profile: Profile, system: string): PortableProfileSnapshot =>
  omitUndefined({
    id: profile.id, system: normalizeKitText(system), ...profileFields(profile),
    starters: profile.starters?.length ? profile.starters.map(starter => ({
      ...promptFields(starter, true), ...extractModelPreset(starter, true),
    })) : undefined,
  })

const toPortableTemplateSnapshot = (template: PromptTemplate): PortableTemplateSnapshot =>
  ({ id: template.id, ...promptFields(template) })

const presetsEqual = (a?: PortableTemplateModelPreset, b?: PortableTemplateModelPreset): boolean =>
  canonicalKitJson(a ?? {}) === canonicalKitJson(b ?? {})

// --- Local filesystem containment & safe readers ---
// Real paths always come from `realpathSync.native`: skill directories arrive canonical from the Hub catalog, and the
// JS `fs.realpathSync` spelling differs on Windows (8.3 short names, letter case), which would make the same directory compare unequal.
const safeRealpath = (targetPath: string): string | undefined => {
  try { return nativeRealpathSync(targetPath) } catch { return undefined }
}

function walkSafeSkillPath(skillDir: string, relPath: string, skillId: string, kind: 'dir' | 'file') {
  let rootStat: Stats
  try {
    rootStat = lstatSync(skillDir)
  } catch (err) {
    if (isEnoent(err)) throw new KitFileNotFoundError(kind === 'file' ? join(skillDir, relPath) : skillDir)
    throw err
  }
  if (rootStat.isSymbolicLink()) {
    throw kitErr('skill_path_escape', `skill directory '${skillId}' is a symlink; refusing to read companion kit`, 403,
      kind === 'file' ? { skillId, path: relPath } : { skillId })
  }
  if (kind === 'dir' && !rootStat.isDirectory()) {
    throw kitErr('kit_manifest_invalid', `skill target '${skillId}' is not a directory`, 400, { skillId })
  }
  const skillDirReal = nativeRealpathSync(skillDir)
  if (!sameCanonicalPath(skillDirReal, skillDir)) {
    throw kitErr('skill_path_escape', `resolved skill directory changed for '${skillId}'`, 403, { skillId })
  }
  let current = skillDir
  let lastStat: Stats | undefined
  for (const seg of relPath.split('/')) {
    current = join(current, seg)
    try {
      lastStat = lstatSync(current)
    } catch (err) {
      if (!isEnoent(err)) throw err
      if (kind === 'file') throw new KitFileNotFoundError(current)
      throw kitErr('kit_manifest_invalid', `companion kit directory '${relPath}' does not exist in skill '${skillId}'`, 400, { skillId, path: relPath })
    }
    if (lastStat.isSymbolicLink()) {
      throw kitErr('skill_path_escape', `companion kit ${kind === 'file' ? 'file' : 'path'} '${relPath}' traverses a symlink in skill '${skillId}'`, 403, { skillId, path: relPath })
    }
  }
  if (!lastStat || !(kind === 'dir' ? lastStat.isDirectory() : lastStat.isFile())) {
    throw kitErr('kit_manifest_invalid', `companion kit path '${relPath}' is not a ${kind === 'dir' ? 'directory' : 'regular file'} in skill '${skillId}'`, 400, { skillId, path: relPath })
  }
  const targetReal = nativeRealpathSync(current)
  if (!isPathWithin(targetReal, skillDirReal) || !sameCanonicalPath(targetReal, current)) {
    throw kitErr('skill_path_escape', `companion kit ${kind === 'dir' ? 'directory' : 'file'} '${relPath}' escapes skill directory '${skillId}'`, 403, { skillId, path: relPath })
  }
  return { targetReal }
}

function readLocalFileInsideSkill(skillDir: string, relPath: string, skillId: string, allowSymlinks = false): string {
  const safeRel = assertSafeSkillRelativePath(relPath)
  const target = allowSymlinks ? join(skillDir, safeRel) : walkSafeSkillPath(skillDir, safeRel, skillId, 'file').targetReal
  const read = readLocalFileBounded(target, skillDir, KIT_FILE_MAX_BYTES, !allowSymlinks)
  if (read.kind === 'content') return read.text
  if (read.kind === 'absent') throw new KitFileNotFoundError(target)
  if (read.failure.stage === 'size_exceeded') {
    throw kitErr('skill_file_too_large', `companion kit file '${skillId}/${safeRel}' exceeds ${KIT_FILE_MAX_BYTES} bytes`, 413, { skillId, path: safeRel, size: read.failure.size, maxBytes: KIT_FILE_MAX_BYTES })
  }
  const details = { skillId, path: safeRel }
  if (read.failure.stage === 'outside_dir') throw kitErr('skill_path_escape', `companion kit file '${skillId}/${safeRel}' escaped its resolved directory`, 403, details)
  throw kitErr('kit_manifest_invalid', `companion kit file '${skillId}/${safeRel}' could not be read (${read.failure.stage})`, 400, details)
}

function walkSafePluginFiles(
  rootReal: string,
  opts: {
    excludeDirs: ReadonlySet<string>
    rejectGzip?: boolean
    pathPrefix: string
    symlinkMsg: (rel: string) => string
    escapeMsg: (rel: string) => string
    errorMeta?: Record<string, unknown>
  },
): Array<{ readonly rel: string; readonly abs: string }> {
  const list: Array<{ rel: string; abs: string }> = []
  const walk = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => compareCodeUnit(a.name, b.name))) {
      if (entry.name.startsWith('.')) continue
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      const abs = join(dir, entry.name)
      const st = lstatSync(abs)
      const fullPath = `${opts.pathPrefix}/${rel}`
      if (st.isSymbolicLink()) throw kitErr('skill_path_escape', opts.symlinkMsg(rel), 403, { ...opts.errorMeta, path: fullPath })
      if (st.isDirectory()) {
        if (!opts.excludeDirs.has(entry.name)) walk(abs, rel)
      } else if (st.isFile()) {
        if (entry.name.endsWith('.gz')) {
          if (opts.rejectGzip) throw kitErr('kit_export_binary_file', `Bundle output unexpectedly emitted binary .gz artifact '${rel}' (emitGzip must be false)`, 422, { path: fullPath })
          continue
        }
        if (!isPathWithin(nativeRealpathSync(abs), rootReal)) throw kitErr('skill_path_escape', opts.escapeMsg(rel), 403, { ...opts.errorMeta, path: fullPath })
        list.push({ rel, abs })
      }
    }
  }
  walk(rootReal, '')
  return list.sort((a, b) => compareCodeUnit(a.rel, b.rel))
}

function hashAndVerifyEmbeddedPluginDir(pluginDirReal: string, skillId: string, relDir: string): string {
  const files = walkSafePluginFiles(pluginDirReal, {
    excludeDirs: EMBEDDED_PLUGIN_EXCLUDED_DIRS,
    pathPrefix: relDir,
    symlinkMsg: (rel) => `embedded plugin directory '${relDir}' in skill '${skillId}' contains symlink '${rel}'`,
    escapeMsg: (rel) => `embedded plugin file '${rel}' escapes '${relDir}' in skill '${skillId}'`,
    errorMeta: { skillId },
  })
  const hash = createHash('sha256')
  for (const item of files) hash.update(item.rel, 'utf8').update('\0', 'utf8').update(readFileSync(item.abs)).update('\0', 'utf8')
  return hash.digest('hex')
}

function decodeUtf8OrThrow(buf: Buffer, relPath: string): string {
  if (buf.includes(0)) {
    throw kitErr('kit_export_binary_file', `Exported kit file '${relPath}' contains binary NUL bytes (only UTF-8 text files are allowed in skill kits)`, 422, { path: relPath })
  }
  try {
    return UTF8_FATAL_DECODER.decode(buf)
  } catch {
    throw kitErr('kit_export_binary_file', `Exported kit file '${relPath}' is not valid UTF-8 text`, 422, { path: relPath })
  }
}

function collectExportablePluginFiles(
  files: Record<string, string>,
  rootDir: string,
  targetPrefix: string,
  options: { excludeDirs: ReadonlySet<string>; rejectGzip?: boolean },
): void {
  let rootStat: Stats
  try {
    rootStat = lstatSync(rootDir)
  } catch (err) {
    if (isEnoent(err)) throw kitErr('plugin_source_missing', `Plugin directory does not exist: ${rootDir}`, 404)
    throw err
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw kitErr('skill_path_escape', `Plugin directory is invalid or a symlink: ${rootDir}`, 403)
  }
  const source = walkSafePluginFiles(nativeRealpathSync(rootDir), {
    ...options,
    pathPrefix: targetPrefix,
    symlinkMsg: (rel) => `Refusing to export symlink '${rel}' inside plugin directory`,
    escapeMsg: (rel) => `Plugin file '${rel}' escapes plugin root directory`,
  })
  for (const item of source) {
    const safeOutRel = assertSafeSkillRelativePath(`${targetPrefix}/${item.rel}`)
    files[safeOutRel] = decodeUtf8OrThrow(readFileSync(item.abs), safeOutRel)
  }
}

// --- `kits-state.json` & upstream kit schemas / parsers ---

const syncedAssetRecordSchema = (baseFields: Record<string, ReturnType<typeof s.string>>) =>
  s.object(
    { baseDigest: s.string({ minLength: 1 }), base: s.object(baseFields, { additionalProperties: true }), baseModelPreset: s.optional(s.anyObject({ additionalProperties: true })) },
    { additionalProperties: true },
  )

const kitsStateValidator = compileValidator<KitsStateFile>(
  s.object(
    {
      schemaVersion: s.literal(SKILL_KIT_SCHEMA_VERSION),
      kits: s.record(
        s.object(
          {
            skillId: s.string(),
            syncedAt: s.number(),
            profiles: s.record(syncedAssetRecordSchema({ id: s.string(), system: s.string() })),
            templates: s.record(syncedAssetRecordSchema({ id: s.string(), label: s.string(), prompt: s.string() })),
            plugins: s.record(s.object({ approvedSourceKey: s.string({ minLength: 1 }), embeddedDigest: s.optional(s.string()) }, { additionalProperties: true })),
          },
          { additionalProperties: true },
        ),
      ),
    },
    { additionalProperties: true },
  ),
)
const kitManifestValidator = compileValidator(
  s.object({
    schemaVersion: s.literal(SKILL_KIT_SCHEMA_VERSION),
    version: s.optional(s.string({ minLength: 1 })),
    plugins: s.optional(s.array(s.object({ id: s.string(), source: s.optional(s.string()), path: s.optional(s.string()) }))),
    profiles: s.optional(s.array(s.object({ id: s.string(), path: s.string() }))),
    templates: s.optional(s.string()),
  }),
)
const portableFields = s.object({ modelHint: s.optional(s.string()) }, { additionalProperties: true })
const upstreamProfileValidator = compileValidator(portableFields)
const upstreamTemplatesValidator = compileValidator(
  s.object({ templates: s.array(portableFields, { maxItems: GLOBAL_TEMPLATES_MAX_ITEMS }) }),
)

function parseSyncedSnapshotMap<TRecord extends { baseDigest: string; base: { id: string }; baseModelPreset?: unknown }>(
  rawMap: Readonly<Record<string, TRecord>>,
  skillId: string,
  section: 'profiles' | 'templates',
): Record<string, TRecord> {
  const out: Record<string, TRecord> = {}
  for (const [assetId, rec] of Object.entries(rawMap)) {
    if (rec.base.id !== assetId) corruptState(`kits['${skillId}'].${section}['${assetId}'].base has invalid snapshot shape`)
    out[assetId] = omitUndefined({ baseDigest: rec.baseDigest, base: rec.base, baseModelPreset: rec.baseModelPreset }) as TRecord
  }
  return out
}

function parseKitsStateFile(raw: unknown): KitsStateFile {
  if (raw === undefined) return { schemaVersion: SKILL_KIT_SCHEMA_VERSION, kits: {} }
  if (!kitsStateValidator.check(raw)) corruptState(formatValidationIssues(kitsStateValidator.errors(raw)))
  const kits: Record<string, SyncedKitState> = {}
  for (const [skillId, rawKit] of Object.entries(raw.kits)) {
    if (rawKit.skillId !== skillId) corruptState(`kits['${skillId}'].skillId mismatch (got ${String(rawKit.skillId)})`)
    if (!Number.isFinite(rawKit.syncedAt)) corruptState(`kits['${skillId}'].syncedAt must be a finite number`)
    const plugins: Record<string, SyncedKitPluginRecord> = {}
    for (const [pluginId, rec] of Object.entries(rawKit.plugins)) {
      plugins[pluginId] = omitUndefined({ approvedSourceKey: rec.approvedSourceKey, embeddedDigest: rec.embeddedDigest })
    }
    kits[skillId] = {
      skillId,
      syncedAt: rawKit.syncedAt,
      profiles: parseSyncedSnapshotMap<SyncedKitProfileRecord>(rawKit.profiles, skillId, 'profiles'),
      templates: parseSyncedSnapshotMap<SyncedKitTemplateRecord>(rawKit.templates, skillId, 'templates'),
      plugins,
    }
  }
  return { schemaVersion: SKILL_KIT_SCHEMA_VERSION, kits }
}

type Baseline = SyncedKitProfileRecord | SyncedKitTemplateRecord
interface LoadedPortableAsset<T extends Baseline> {
  readonly id: string
  readonly record: T
  readonly modelHint?: string
}
type LoadedUpstreamProfile = LoadedPortableAsset<SyncedKitProfileRecord>
type LoadedUpstreamTemplate = LoadedPortableAsset<SyncedKitTemplateRecord>
interface LoadedUpstreamPlugin {
  readonly id: string
  readonly source?: string
  readonly path?: string
  readonly resolvedPath?: string
  readonly sourceKey: string
  readonly embeddedDigest?: string
  readonly remotePathUnsupported?: boolean
}
function parseValidatedJson<T>(
  rawText: string,
  jsonLabel: string,
  schemaLabel: string,
  validator: CompiledSchemaValidator<T>,
  jsonDetails: Record<string, unknown>,
  schemaDetails: Record<string, unknown> = jsonDetails,
): T {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch (err) {
    throw kitErr('kit_manifest_invalid', `invalid JSON in ${jsonLabel}: ${errorMessageOf(err)}`, 400, jsonDetails)
  }
  if (!validator.check(parsed)) {
    throw kitErr('kit_manifest_invalid', `${schemaLabel} validation failed: ${formatValidationIssues(validator.errors(parsed))}`, 400, schemaDetails)
  }
  return parsed
}

function buildLoadedPortableAsset<S extends PortableProfileSnapshot | PortableTemplateSnapshot>(
  skillId: string, kind: 'profile' | 'template', base: S, source: PortableTemplateModelPreset, initialHint?: string,
) {
  const { id } = base
  const { model } = source
  const tier = model ? parseModelTierRef(model) : undefined
  if (tier !== undefined && !isValidModelTierId(tier)) {
    throw kitErr('kit_manifest_invalid', `companion ${kind} '${id}' has invalid tier model reference '${model}'`, 400, { skillId, [`${kind}Id`]: id, model })
  }
  // Concrete provider/model refs are host-specific (L2); downgrade to read-only hint instead of auto-syncing.
  const modelHint = initialHint ?? (tier === undefined ? model || undefined : undefined)
  const baseModelPreset = extractModelPreset({ ...source, model: tier === undefined ? undefined : model }, kind === 'template')
  const record = omitUndefined({ baseDigest: computeKitDigest(base), base, baseModelPreset })
  return omitUndefined({ id, record, modelHint })
}

function parseKitManifestJson(rawText: string, skillId: string): SkillKitManifest {
  const parsed = parseValidatedJson(rawText, `${SKILL_KIT_MANIFEST_PATH} of skill '${skillId}'`, SKILL_KIT_MANIFEST_PATH, kitManifestValidator, { skillId })
  const version = parsed.version?.trim()
  if (version === '') throw kitErr('kit_manifest_invalid', `${SKILL_KIT_MANIFEST_PATH} version must be a non-empty string`, 400, { skillId })

  const assertNotDup = (seen: Set<string>, kind: 'plugin' | 'profile', id: string): void => {
    if (seen.has(id)) throw kitErr('kit_duplicate_asset_id', `${SKILL_KIT_MANIFEST_PATH} declares duplicate ${kind} id '${id}'`, 400, { skillId, kind, id })
    seen.add(id)
  }

  const pluginIds = new Set<string>()
  const plugins = parsed.plugins?.map((item, i) => {
    if (!isValidExternalPluginId(item.id)) {
      throw kitErr('kit_manifest_invalid', `plugins[${i}].id '${item.id}' is invalid (must be an external plugin ID; builtin:/core: forbidden)`, 400, { skillId, index: i, pluginId: item.id })
    }
    assertNotDup(pluginIds, 'plugin', item.id)
    const hasSource = item.source !== undefined
    if (hasSource === (item.path !== undefined)) {
      throw kitErr('kit_manifest_invalid', `plugins[${i}] ('${item.id}') must declare exactly one of 'source' or 'path'`, 400, { skillId, pluginId: item.id })
    }
    return hasSource
      ? { id: item.id, source: assertRemotePluginSource(item.source, 'kit_manifest_invalid') }
      : { id: item.id, path: assertSafeKitRelativePath(item.path, `plugins[${i}].path`) }
  })

  const profileIds = new Set<string>()
  const profiles = parsed.profiles?.map((item, i) => {
    if (!isValidProfileId(item.id)) throw kitErr('kit_manifest_invalid', `profiles[${i}].id '${item.id}' is not a valid profile ID`, 400, { skillId, index: i, profileId: item.id })
    if (item.id === DEFAULT_PROFILE_ID) throw kitErr('kit_manifest_invalid', `companion kit cannot target reserved default profile '${DEFAULT_PROFILE_ID}'`, 400, { skillId, profileId: item.id })
    assertNotDup(profileIds, 'profile', item.id)
    return { id: item.id, path: assertSafeKitRelativePath(item.path, `profiles[${i}].path`) }
  })

  return omitUndefined({
    schemaVersion: SKILL_KIT_SCHEMA_VERSION,
    version,
    plugins,
    profiles,
    templates: parsed.templates !== undefined ? assertSafeKitRelativePath(parsed.templates, 'templates') : undefined,
  })
}

function parseUpstreamProfileBundle(
  skillId: string,
  entry: SkillKitProfileEntry,
  profileJsonText: string,
  systemMdText: string,
): LoadedUpstreamProfile {
  const path = `${entry.path}/profile.json`
  const raw = parseValidatedJson(profileJsonText, `'${path}'`, `'${path}'`, upstreamProfileValidator, { skillId, profileId: entry.id, path }, { skillId, profileId: entry.id })
  const obj = raw as Record<string, unknown>
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_PROFILE_FIELDS.has(key)) {
      throw kitErr('kit_manifest_invalid', `companion profile '${entry.id}' cannot declare forbidden field '${key}' in profile.json`, 400, { skillId, profileId: entry.id, field: key })
    }
  }
  if (Object.hasOwn(obj, 'id') && obj['id'] !== entry.id) {
    throw kitErr('kit_manifest_invalid', `companion profile '${entry.id}' profile.json.id ('${String(obj['id'])}') does not match kit.json entry id`, 400, { skillId, profileId: entry.id })
  }
  const { modelHint, ...fields } = raw

  let validated: Profile
  try {
    validated = validateProfileInput({ ...fields, id: entry.id })
  } catch (err) {
    throw kitErr('kit_manifest_invalid', `companion profile '${entry.id}' validation failed: ${errorMessageOf(err)}`, 400, { skillId, profileId: entry.id })
  }
  return buildLoadedPortableAsset(skillId, 'profile', toPortableProfileSnapshot(validated, systemMdText), validated, modelHint?.trim() || undefined)
}

function parseUpstreamTemplatesBundle(skillId: string, templatesPath: string, templatesJsonText: string): LoadedUpstreamTemplate[] {
  const raw = parseValidatedJson(templatesJsonText, `'${templatesPath}'`, `'${templatesPath}'`, upstreamTemplatesValidator, { skillId, path: templatesPath })
  const seenIds = new Set<string>()
  return raw.templates.map((item, i) => {
    const { modelHint, ...fields } = item
    const validated = validatePromptTemplate(fields, {
      fail: (msg) => { throw kitErr('kit_manifest_invalid', `'${templatesPath}' templates[${i}]: ${msg}`, 400, { skillId, path: templatesPath, index: i }) },
    })
    if (seenIds.has(validated.id)) {
      throw kitErr('kit_duplicate_asset_id', `'${templatesPath}' declares duplicate template id '${validated.id}'`, 400, { skillId, kind: 'template', id: validated.id })
    }
    seenIds.add(validated.id)
    return buildLoadedPortableAsset(skillId, 'template', toPortableTemplateSnapshot(validated), validated, modelHint?.trim() || undefined)
  })
}

// --- Parameterized asset descriptors for status & baseline-recording pipelines ---

function indexKitAssetOwners(kits: Readonly<Record<string, SyncedKitState>>, excludeSkillId?: string) {
  const profiles = new Map<string, string>()
  const templates = new Map<string, string>()
  for (const [ownerSkillId, kitState] of Object.entries(kits)) {
    if (ownerSkillId === excludeSkillId) continue
    for (const id of Object.keys(kitState.profiles)) if (!profiles.has(id)) profiles.set(id, ownerSkillId)
    for (const id of Object.keys(kitState.templates)) if (!templates.has(id)) templates.set(id, ownerSkillId)
  }
  return { profiles, templates }
}

function reconcilePortableAsset<T extends Baseline>(
  { id, record, modelHint }: LoadedPortableAsset<T>, baseRec: T | undefined,
  ownerSkillId: string | undefined, missingTier: string | undefined,
  local: T['base'] | undefined, localModelPreset?: PortableTemplateModelPreset, managedByPlugin?: string,
) {
  const upstream: T['base'] = record.base
  const upstreamModelPreset = record.baseModelPreset
  const base: T['base'] | undefined = baseRec?.base
  if (ownerSkillId !== undefined) return omitUndefined({
    id, status: 'owned_by_other_kit' as const, ownerSkillId, upstream, upstreamModelPreset, modelHint, missingTier,
  })

  const baseModelPreset = baseRec?.baseModelPreset
  const syncable = upstreamModelPreset !== undefined && missingTier === undefined &&
    (baseRec ? !!local && presetsEqual(localModelPreset, baseModelPreset) : !local)
  let status: SkillKitAssetStatus
  if (!baseRec) status = local ? 'unmanaged_collision' : 'uninstalled'
  else if (!local) status = 'deleted_locally'
  else {
    const upstreamChanged = record.baseDigest !== baseRec.baseDigest
    if (computeKitDigest(local) !== baseRec.baseDigest) status = upstreamChanged ? 'conflict' : 'local_ahead'
    else status = upstreamChanged || (syncable && !presetsEqual(upstreamModelPreset, baseModelPreset)) ? 'clean_update' : 'up_to_date'
  }
  const showLocal = status === 'conflict' || status === 'unmanaged_collision' || status === 'local_ahead'
  return omitUndefined({
    id, status, managedByPlugin, upstream, base: status === 'conflict' ? base : undefined,
    local: showLocal ? local : undefined, upstreamModelPreset, baseModelPreset, localModelPreset,
    modelPresetSyncable: syncable ? true : undefined, modelHint, missingTier,
  })
}

function reconcilePluginStatusItem(input: {
  skillId: string
  nodeId?: string
  upstream: LoadedUpstreamPlugin
  installed?: PluginSummary
  managedRecord?: PluginPackageRecord
  prevPlugin?: SyncedKitPluginRecord
}): SkillKitPluginStatusItem {
  const { skillId, nodeId, upstream, installed, managedRecord, prevPlugin } = input
  if (upstream.remotePathUnsupported) {
    return {
      id: upstream.id, status: 'remote_plugin_path_unsupported', path: upstream.path, sourceKey: upstream.sourceKey,
      diagnostic: `Skill '${skillId}' is on remote node '${nodeId ?? 'remote'}' and declares embedded plugin path '${upstream.path}', which cannot be installed directly onto the Hub host; sync the skill on the Hub machine or switch to a remote npm:/git: source.`,
    }
  }
  let status: SkillKitPluginStatus = 'installed'
  let contentChanged: true | undefined
  if (!installed) {
    status = 'missing'
  } else if (prevPlugin) {
    if (prevPlugin.approvedSourceKey !== upstream.sourceKey) status = 'source_changed'
    else if (upstream.embeddedDigest && prevPlugin.embeddedDigest && prevPlugin.embeddedDigest !== upstream.embeddedDigest) contentChanged = true
  } else {
    const managedSource = managedRecord?.source ?? installed.managed?.source
    if (managedSource) {
      if (upstream.source !== undefined) {
        if (managedSource.kind === 'local' || managedSource.raw !== upstream.source) status = 'source_changed'
      } else {
        const installedReal = managedSource.kind === 'local' ? safeRealpath(managedSource.path) : undefined
        if (managedSource.kind !== 'local' || (upstream.resolvedPath && installedReal && !sameCanonicalPath(installedReal, upstream.resolvedPath))) {
          status = 'source_changed'
        }
      }
    }
  }
  return omitUndefined({
    id: upstream.id, status, source: upstream.source, path: upstream.path, resolvedPath: upstream.resolvedPath,
    sourceKey: upstream.sourceKey, approvedSourceKey: prevPlugin?.approvedSourceKey,
    installedVersion: installed?.version, enabled: installed?.enabled, contentChanged,
  })
}

/** Validate requested IDs before loading local catalogs. Resolve ownership and baselines only under the ledger lock. */
function selectKitAssets<T extends { id: string }>(skillId: string, kind: 'profile' | 'template' | 'plugin', assets: readonly T[], ids?: readonly string[]) {
  const selected = ids && new Set(ids)
  if (selected) {
    const declared = new Set(assets.map(asset => asset.id))
    for (const id of selected) {
      if (!declared.has(id)) throw kitErr('validation_error', `${kind} '${id}' is not declared in '${skillId}' ${SKILL_KIT_MANIFEST_PATH}`, 400, { skillId, [`${kind}Id`]: id })
    }
  }
  return function record<R>(previous: Record<string, R> | undefined, resolve: (asset: T, prior: R | undefined, explicit: boolean) => R | undefined) {
    const records: Record<string, R> = {}
    for (const asset of assets) {
      const prior = previous?.[asset.id]
      const next = selected && !selected.has(asset.id) ? prior : resolve(asset, prior, selected !== undefined)
      if (next !== undefined) records[asset.id] = next
    }
    return records
  }
}

// --- Two-tier secret scanner & export helpers ---

function scanSuspectedSecrets(files: Readonly<Record<string, string>>, sortedKeys: readonly string[]) {
  const findings: Array<{ readonly path: string; readonly line: number; readonly kind: string }> = []
  for (const relPath of sortedKeys) {
    const lines = files[relPath]!.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const rule = SUSPECTED_SECRET_PATTERNS.find((r) => r.regex.test(lines[i]!))
      if (rule) findings.push({ path: relPath, line: i + 1, kind: rule.kind })
    }
  }
  return findings
}

function buildStarterSkillMd(skillId: string, opts: {
  name?: string; description?: string; profileIds: readonly string[]; templateIds: readonly string[]
  plugins: readonly SkillKitPluginEntry[]; includedSkillIds: readonly string[]
}): string {
  const title = opts.name?.trim() || skillId
  const desc = opts.description?.trim() ||
    `Companion Helmx skill kit for ${title} (install or sync bundled profiles, prompt templates, and plugin dependencies via /skill:${skillId}).`
  const lines = [
    '---', `name: ${JSON.stringify(title)}`, `description: ${JSON.stringify(desc)}`, '---', '', `# ${title}`, '',
    'This skill ships a Helmx companion kit (`helmx/kit.json`). Load `skill-kits` to synchronize or update its assets cleanly without overwriting local paths, concrete models, or `MEMORY.md`.', '',
  ]
  const sections: ReadonlyArray<[string, readonly string[]]> = [
    ['Companion Profiles', opts.profileIds.map((id) => `- \`${id}\` (\`helmx/profiles/${id}/\`)`)],
    ['Global Prompt Templates', opts.templateIds.map((id) => `- \`${id}\` (\`helmx/templates/templates.json\`)`)],
    ['Plugin Dependencies', opts.plugins.map((p) => (p.source !== undefined ? `- \`${p.id}\` (remote source: \`${p.source}\`)` : `- \`${p.id}\` (bundled at \`${p.path}/\`)`))],
    ['Referenced Custom Skills', opts.includedSkillIds.map((id) => `- \`${id}\` (\`references/included-skills/${id}/SKILL.md\`)`)],
  ]
  for (const [heading, bullets] of sections) if (bullets.length > 0) lines.push(`## ${heading}`, '', ...bullets, '')
  return lines.join('\n')
}

function applyExportedModelFields(
  out: Record<string, unknown>,
  src: PortableTemplateModelPreset,
  label: string,
  concretePolicy: 'downgrade' | 'strip',
  warnings: string[],
): void {
  const concrete = src.model && parseModelTierRef(src.model) === undefined
  if (concrete) {
    if (concretePolicy === 'downgrade') {
      out['modelHint'] = src.model
      warnings.push(`${label}: downgraded concrete model '${src.model}' to read-only modelHint (use tier/<id> for portable presets)`)
    } else {
      warnings.push(`${label}: stripped concrete model '${src.model}' (use tier/<id> for portable presets)`)
    }
  }
  Object.assign(out, extractModelPreset({ ...src, model: concrete ? undefined : src.model }, true))
}

// --- KitSyncEngine ---

export class KitSyncEngine {
  constructor(private readonly deps: KitSyncEngineDeps) {}

  private get statePath(): string {
    return join(this.deps.assetSources.getHubDataDir(), 'kits-state.json')
  }

  private async readStateUnlocked(): Promise<KitsStateFile> {
    const path = this.statePath
    let text: string
    try { text = await readFile(path, 'utf8') } catch (err) {
      if (isEnoent(err)) return parseKitsStateFile(undefined)
      throw err
    }
    try { return parseKitsStateFile(JSON.parse(text)) } catch (err) {
      if (err instanceof HelmxError) throw err
      corruptState(`failed to parse JSON in ${path}: ${errorMessageOf(err)}`)
    }
  }

  /** Current baseline ledger under the ledger file lock. */
  async readState(): Promise<KitsStateFile> {
    return this.deps.withFileLock(this.statePath, () => this.readStateUnlocked())
  }

  private async writeState(stateFile: KitsStateFile): Promise<void> {
    await this.deps.atomicWriteFile(this.statePath, `${JSON.stringify(stateFile, null, 2)}\n`)
  }

  private async loadLocalCatalogs() {
    return {
      profiles: new Map((await this.deps.profiles.list()).map((p) => [p.id, p])),
      templates: new Map((await this.deps.assetSources.listTemplates()).map((t) => [t.id, t])),
      plugins: new Map(this.deps.listPlugins().map((p) => [p.id, p])),
    }
  }

  private hasKitCandidate(skill: SkillSummary, localSkillDir?: string): boolean {
    if (skill.references.includes(SKILL_KIT_MANIFEST_PATH)) return true
    if (!localSkillDir) return false
    try {
      const helmxStat = lstatSync(join(localSkillDir, 'helmx'))
      if (helmxStat.isSymbolicLink()) return true
      if (!helmxStat.isDirectory()) return false
      lstatSync(join(localSkillDir, SKILL_KIT_MANIFEST_PATH))
      return true
    } catch (err) {
      return !isEnoent(err)
    }
  }

  private async discoverSkills(scope: SkillScopeTarget, conversationId?: number): Promise<SkillSummary[]> {
    if (scope.cwd !== undefined && scope.nodeId === undefined) {
      throw kitErr('validation_error', 'cwd requires an explicit nodeId', 400, { cwd: scope.cwd })
    }
    return this.deps.assetSources.listSkills(scope, conversationId)
  }

  private async readProfileSystemSafe(profileId: string): Promise<string> {
    try { return await this.deps.profiles.getSystem(profileId) } catch (err) {
      if (isNotFound(err)) return ''
      throw err
    }
  }

  private async loadKitBundle(skill: SkillSummary, scope: SkillScopeTarget, check: () => void) {
    const localSkillDir = this.deps.assetSources.resolveLocalSkillDir(skill, scope)
    const readKitFile = async (relPath: string): Promise<string> => {
      check()
      try {
        if (localSkillDir !== undefined) return readLocalFileInsideSkill(localSkillDir, relPath, skill.id)
        if (scope.nodeId === undefined && scope.conversationId === undefined) throw kitErr('unsupported', 'scoped skill reader is not available for remote kit', 501)
        return await this.deps.assetSources.readRemoteSkillFile(skill, relPath, scope)
      } catch (err) {
        if (isNotFound(err)) throw kitErr('kit_manifest_invalid', `companion kit file '${relPath}' not found in skill '${skill.id}'`, 400, { skillId: skill.id, path: relPath })
        throw err
      }
    }

    const manifest = parseKitManifestJson(await readKitFile(SKILL_KIT_MANIFEST_PATH), skill.id)
    const profiles: LoadedUpstreamProfile[] = []
    for (const entry of manifest.profiles ?? []) {
      if (localSkillDir !== undefined) walkSafeSkillPath(localSkillDir, entry.path, skill.id, 'dir')
      profiles.push(parseUpstreamProfileBundle(skill.id, entry, await readKitFile(`${entry.path}/profile.json`), await readKitFile(`${entry.path}/SYSTEM.md`)))
    }
    const templates = manifest.templates !== undefined
      ? parseUpstreamTemplatesBundle(skill.id, manifest.templates, await readKitFile(manifest.templates))
      : []
    const plugins: LoadedUpstreamPlugin[] = (manifest.plugins ?? []).map((entry) => {
      if (entry.source !== undefined) return { id: entry.id, source: entry.source, sourceKey: `source:${entry.source}` }
      const relPath = entry.path!
      if (localSkillDir === undefined) return { id: entry.id, path: relPath, sourceKey: `path:${relPath}`, remotePathUnsupported: true }
      const resolvedPath = walkSafeSkillPath(localSkillDir, relPath, skill.id, 'dir').targetReal
      return { id: entry.id, path: relPath, resolvedPath, sourceKey: `path:${relPath}`, embeddedDigest: hashAndVerifyEmbeddedPluginDir(resolvedPath, skill.id, relPath) }
    })
    return { manifest, profiles, templates, plugins }
  }

  private checkBundle(bundle: Awaited<ReturnType<KitSyncEngine['loadKitBundle']>>, owners: ReturnType<typeof indexKitAssetOwners>) {
    for (const section of ['profiles', 'templates'] as const) {
      for (const asset of bundle[section]) {
        checkAsset(this.deps, section === 'profiles' ? 'profile' : 'template', asset.id)
        checkTierRef(this.deps, asset.record.baseModelPreset?.model)
        const owner = owners[section].get(asset.id)
        if (owner) checkKit(this.deps, owner)
      }
    }
    for (const plugin of bundle.plugins) checkAsset(this.deps, 'plugin', plugin.id)
  }

  private resolveMissingTier(modelRef: string | undefined, tiers: Readonly<Record<string, ModelTierSpec>>): string | undefined {
    const tierId = modelRef !== undefined ? parseModelTierRef(modelRef) : undefined
    if (tierId === undefined) return undefined
    const spec = tiers[tierId]
    if (!spec) return tierId
    const slash = spec.model.indexOf('/')
    return slash > 0 && slash < spec.model.length - 1 && this.deps.assetSources.isModelDisabled(spec.model.slice(0, slash), spec.model.slice(slash + 1))
      ? tierId
      : undefined
  }

  /** Scan visible skills containing `helmx/kit.json` and return deterministic reconciliation diffs. */
  async listStatus(scope: SkillScopeTarget = {}, conversationId?: number): Promise<SkillKitsStatusResponse> {
    const checkScope = guardScope(this.deps, scope, conversationId)
    const check = () => {
      checkScope()
      this.deps.assertResourceAccess(catalogRead.resolve(), 'read')
    }
    check()
    const visibleSkills = await this.discoverSkills(scope, conversationId)
    check()
    const stateFile = await this.readState()
    const owners = indexKitAssetOwners(stateFile.kits)
    const catalogs = await this.loadLocalCatalogs()
    const registeredTiers = this.deps.assetSources.getRegisteredTiers()

    const kits: SkillKitStatusSummary[] = []
    const checks: (() => void)[] = []
    for (const skill of visibleSkills) {
      const checkSource = () => checkKit(this.deps, skill.id)
      if (!canAccess(checkSource)) continue
      if (!this.hasKitCandidate(skill, this.deps.assetSources.resolveLocalSkillDir(skill, scope))) continue
      let bundle: Awaited<ReturnType<typeof this.loadKitBundle>>
      try {
        bundle = await this.loadKitBundle(skill, scope, () => { check(); checkSource() })
      } catch (err) {
        if (err instanceof HelmxError && !['kit_manifest_invalid', 'kit_duplicate_asset_id', 'skill_path_escape', 'validation_error'].includes(err.code)) throw err
        checks.push(checkSource)
        kits.push(omitUndefined({
          skillId: skill.id, source: skill.source, status: 'invalid_manifest' as const,
          error: this.deps.redact(errorMessageOf(err)), errorCode: err instanceof HelmxError ? err.code : undefined,
          profiles: [], templates: [], plugins: [],
        }))
        continue
      }

      const checkSources = () => { checkSource(); this.checkBundle(bundle, owners) }
      if (!canAccess(checkSources)) continue
      checks.push(checkSources)
      const prevKitState = stateFile.kits[skill.id]
      const otherOwner = (owner?: string) => owner === skill.id ? undefined : owner
      const missingTier = (asset: LoadedPortableAsset<Baseline>) =>
        this.resolveMissingTier(asset.record.baseModelPreset?.model, registeredTiers)
      const profileItems: SkillKitProfileStatusItem[] = []
      for (const asset of bundle.profiles) {
        const local = catalogs.profiles.get(asset.id)
        const snapshot = local && toPortableProfileSnapshot(local, await this.readProfileSystemSafe(local.id))
        profileItems.push(reconcilePortableAsset(
          asset, prevKitState?.profiles[asset.id], otherOwner(owners.profiles.get(asset.id)), missingTier(asset),
          snapshot, local && extractModelPreset(local, false), local?.managedByPlugin,
        ))
      }
      const templateItems: SkillKitTemplateStatusItem[] = bundle.templates.map(asset => {
        const local = catalogs.templates.get(asset.id)
        return reconcilePortableAsset(
          asset, prevKitState?.templates[asset.id], otherOwner(owners.templates.get(asset.id)), missingTier(asset),
          local && toPortableTemplateSnapshot(local), local && extractModelPreset(local, true),
        )
      })
      const pluginItems: SkillKitPluginStatusItem[] = bundle.plugins.map((upstream) =>
        reconcilePluginStatusItem({
          skillId: skill.id, nodeId: scope.nodeId, upstream,
          installed: catalogs.plugins.get(upstream.id),
          managedRecord: this.deps.assetSources.getManagedPluginRecord(upstream.id),
          prevPlugin: prevKitState?.plugins[upstream.id],
        }),
      )

      kits.push(omitUndefined({
        skillId: skill.id, source: skill.source, version: bundle.manifest.version,
        status: aggregateKitStatus(prevKitState !== undefined, profileItems, templateItems, pluginItems),
        syncedAt: prevKitState?.syncedAt, profiles: profileItems, templates: templateItems, plugins: pluginItems,
      }))
    }
    check()
    for (const recheck of checks) recheck()
    return { kits: kits.sort((a, b) => compareCodeUnit(a.skillId, b.skillId)) }
  }

  /** Verify disk state and advance (or remove) baseline records for a companion kit in `kits-state.json`. */
  async recordKit(input: SkillKitRecordInput, conversationId?: number): Promise<SkillKitRecordResult> {
    this.deps.assetSources.assertWritable()
    assertValidSkillIdOrThrow(input.id, 'skill id')

    const checkScope = guardScope(this.deps, input, conversationId)
    const check = () => {
      checkScope()
      this.deps.assertResourceAccess(kitManage.resolve(input, {}), 'manage')
      if (!input.remove) checkKit(this.deps, input.id)
    }
    check()
    if (input.remove === true) {
      await this.deps.withFileLock(this.statePath, async () => {
        const stateFile = await this.readStateUnlocked()
        if (Object.hasOwn(stateFile.kits, input.id)) {
          delete stateFile.kits[input.id]
          check()
          await this.writeState(stateFile)
        }
      })
      checkScope()
      this.deps.assertResourceAccess(kitManage.resolve(input, {}), 'read')
      return { ok: true, skillId: input.id, removed: true }
    }

    const scope: SkillScopeTarget = omitUndefined({ nodeId: input.nodeId, cwd: input.cwd, conversationId: input.conversationId })
    const skill = (await this.discoverSkills(scope, conversationId)).find((s) => s.id === input.id)
    if (!skill) throw kitErr('not_found', `skill '${input.id}' not found`, 404, { skillId: input.id })
    if (!this.hasKitCandidate(skill, this.deps.assetSources.resolveLocalSkillDir(skill, scope))) {
      throw kitErr('not_found', `skill '${input.id}' does not contain a companion kit (${SKILL_KIT_MANIFEST_PATH})`, 404, { skillId: input.id })
    }

    const bundle = await this.loadKitBundle(skill, scope, check)
    check()
    const recordProfiles = selectKitAssets(input.id, 'profile', bundle.profiles, input.profiles)
    const recordTemplates = selectKitAssets(input.id, 'template', bundle.templates, input.templates)
    const recordPlugins = selectKitAssets(input.id, 'plugin', bundle.plugins, input.plugins)
    const catalogs = await this.loadLocalCatalogs()

    const { nextState, owners } = await this.deps.withFileLock(this.statePath, async () => {
      const stateFile = await this.readStateUnlocked()
      const prevKit = stateFile.kits[input.id]
      const owners = indexKitAssetOwners(stateFile.kits, input.id)
      check()
      this.checkBundle(bundle, owners)

      const skillId = input.id
      function portable<T extends Baseline>(kind: 'profile' | 'template', asset: LoadedPortableAsset<T>, prior: T | undefined, explicit: boolean) {
        const { id } = asset
        const section = kind === 'profile' ? 'profiles' : 'templates'
        const ownerSkillId = owners[section].get(id)
        const details = { skillId, [`${kind}Id`]: id }
        if (ownerSkillId !== undefined) {
          if (explicit) throw kitErr('kit_asset_owned_by_other', `${kind} '${id}' is already owned by companion kit '${ownerSkillId}'`, 409, { ...details, ownerSkillId })
          return
        }
        if (!catalogs[section].has(id)) {
          if (explicit) throw kitErr('kit_asset_not_installed', `${kind} '${id}' does not exist locally yet; ${kind === 'profile' ? 'create' : 'save'} it before recording baseline`, 409, details)
          return prior // Preserve deleted_locally so updates never resurrect a user-deleted asset.
        }
        const managedByPlugin = kind === 'profile' ? catalogs.profiles.get(id)?.managedByPlugin : undefined
        if (managedByPlugin !== undefined) {
          if (explicit) throw kitErr('profile_managed_by_plugin', `profile '${id}' is managed by '${managedByPlugin}' and cannot be claimed by a kit`, 403, { ...details, managedByPlugin })
          return
        }
        return asset.record
      }

      const updated: SyncedKitState = {
        skillId,
        syncedAt: (this.deps.now ?? Date.now)(),
        profiles: recordProfiles(prevKit?.profiles, (asset, prior, explicit) => portable('profile', asset, prior, explicit)),
        templates: recordTemplates(prevKit?.templates, (asset, prior, explicit) => portable('template', asset, prior, explicit)),
        plugins: recordPlugins(prevKit?.plugins, (plugin, _prior, explicit) => {
          const pluginId = plugin.id
          if (plugin.remotePathUnsupported) {
            if (explicit) throw kitErr('remote_plugin_path_unsupported', `plugin '${pluginId}' uses embedded path '${plugin.path}' on a remote node and cannot be recorded as installed from Hub`, 400, { skillId, pluginId })
            return
          }
          if (!catalogs.plugins.has(pluginId)) {
            if (explicit) throw kitErr('kit_plugin_not_installed', `plugin '${pluginId}' is not installed on Hub yet; install it before recording baseline`, 409, { skillId, pluginId })
            return
          }
          return omitUndefined({ approvedSourceKey: plugin.sourceKey, embeddedDigest: plugin.embeddedDigest })
        }),
      }
      stateFile.kits[input.id] = updated
      check()
      this.checkBundle(bundle, owners)
      await this.writeState(stateFile)
      return { nextState: updated, owners }
    })

    checkScope()
    checkKit(this.deps, input.id)
    this.checkBundle(bundle, owners)
    return { ok: true, skillId: input.id, state: nextState }
  }

  /**
   * Sanitize local profiles, global prompt templates, and external plugins (`bundle` / `source` / `reference`)
   * into a pure UTF-8 file map guarded by `SecretStash` hard blocking, heuristic detection, and a 4 MiB cap.
   */
  async exportKit(input: SkillKitExportInput, conversationId?: number): Promise<SkillKitExportResult> {
    if (!isJsonObject(input)) throw kitErr('validation_error', 'kit export input must be a JSON object', 400)
    assertValidSkillIdOrThrow(input.skillId, 'skillId')

    const files: Record<string, string> = {}
    const warnings: string[] = []
    const profileIds = assertUniqueIds(input.profiles ?? [], 'profile')
    const templateIds = assertUniqueIds(input.templates ?? [], 'template')
    const pluginInputs = assertUniquePluginInputs(input.plugins ?? [])

    const checkScope = guardScope(this.deps, {}, conversationId)
    const check = () => {
      checkScope()
      this.deps.assertResourceAccess(kitExport.resolve(), 'manage')
      for (const id of profileIds) checkAsset(this.deps, 'profile', id)
      for (const id of templateIds) checkAsset(this.deps, 'template', id)
      for (const { id } of pluginInputs) checkAsset(this.deps, 'plugin', id)
    }
    check()
    const { manifestProfiles, referencedSkillIds } = await this.exportProfiles(
      input.skillId, profileIds, input.includeReferencedSkills === true, files, warnings,
    )
    const checkSources = () => {
      check()
      for (const id of referencedSkillIds) checkAsset(this.deps, 'skill', id)
    }
    checkSources()
    const manifestTemplatesPath = await this.exportTemplates(templateIds, files, warnings)
    const includedSkillIds = await this.bundleReferencedSkills(referencedSkillIds, files, warnings, conversationId)
    checkSources()
    const manifestPlugins = await this.exportPlugins(pluginInputs, files, warnings, checkSources)
    checkSources()

    const manifest: SkillKitManifest = omitUndefined({
      schemaVersion: SKILL_KIT_SCHEMA_VERSION,
      version: input.version?.trim() || undefined,
      plugins: manifestPlugins.length > 0 ? manifestPlugins : undefined,
      profiles: manifestProfiles.length > 0 ? manifestProfiles : undefined,
      templates: manifestTemplatesPath,
    })
    files[SKILL_KIT_MANIFEST_PATH] = `${JSON.stringify(manifest, null, 2)}\n`
    files['SKILL.md'] = buildStarterSkillMd(input.skillId, {
      name: input.name, description: input.description, profileIds, templateIds, plugins: manifestPlugins, includedSkillIds,
    })
    return this.finalizeExport(files, warnings, input.allowSuspectedSecrets === true)
  }

  private async exportProfiles(
    skillId: string, profileIds: readonly string[], includeReferencedSkills: boolean,
    files: Record<string, string>, warnings: string[],
  ) {
    const manifestProfiles: SkillKitProfileEntry[] = []
    const referencedSkillIds = new Set<string>()
    for (const profileId of profileIds) {
      if (!isValidProfileId(profileId)) throw kitErr('validation_error', `illegal profile id: ${profileId}`, 400, { profileId })
      if (profileId === DEFAULT_PROFILE_ID) throw kitErr('validation_error', `default profile '${DEFAULT_PROFILE_ID}' cannot be exported into a companion kit`, 400, { profileId })
      const profile = await this.deps.profiles.get(profileId)
      if (!profile) throw kitErr('not_found', `profile not found: ${profileId}`, 404, { profileId })
      const system = await this.readProfileSystemSafe(profileId)

      const exported: Record<string, unknown> = { id: profile.id, ...profileFields(profile) }
      if (includeReferencedSkills && profile.skills) {
        for (const refId of profile.skills) if (refId !== skillId) referencedSkillIds.add(refId)
      }
      if (profile.starters?.length) {
        exported['starters'] = profile.starters.map((starter) => {
          const out = promptFields(starter, true)
          applyExportedModelFields(out, starter, `profile '${profileId}' starter '${starter.label}'`, 'strip', warnings)
          return out
        })
      }
      applyExportedModelFields(exported, profile, `profile '${profileId}'`, 'downgrade', warnings)

      const relDir = `helmx/profiles/${profileId}`
      files[`${relDir}/profile.json`] = `${JSON.stringify(exported, null, 2)}\n`
      files[`${relDir}/SYSTEM.md`] = normalizeKitText(system)
      manifestProfiles.push({ id: profileId, path: relDir })
    }
    return { manifestProfiles, referencedSkillIds }
  }

  private async exportTemplates(templateIds: readonly string[], files: Record<string, string>, warnings: string[]): Promise<string | undefined> {
    if (templateIds.length === 0) return undefined
    const templateById = new Map((await this.deps.assetSources.listTemplates()).map((t) => [t.id, t]))
    const exportedTemplates = templateIds.map((templateId) => {
      const tpl = templateById.get(templateId)
      if (!tpl) throw kitErr('not_found', `template not found: ${templateId}`, 404, { templateId })
      const out = { ...toPortableTemplateSnapshot(tpl) }
      applyExportedModelFields(out, tpl, `template '${templateId}'`, 'downgrade', warnings)
      return out
    })
    const path = 'helmx/templates/templates.json'
    files[path] = `${JSON.stringify({ templates: exportedTemplates }, null, 2)}\n`
    return path
  }

  private async bundleReferencedSkills(referencedSkillIds: ReadonlySet<string>, files: Record<string, string>, warnings: string[], conversationId?: number): Promise<string[]> {
    if (referencedSkillIds.size === 0) return []
    const scope: SkillScopeTarget = {}
    const hubSkillById = new Map((await this.discoverSkills(scope, conversationId)).map((skill) => [skill.id, skill]))
    const includedSkillIds: string[] = []
    for (const refId of [...referencedSkillIds].sort(compareCodeUnit)) {
      const summary = hubSkillById.get(refId)
      if (!summary) { warnings.push(`referenced skill '${refId}' was not found on Hub and was omitted`); continue }
      if (summary.managedByPlugin !== undefined) continue
      const directory = this.deps.assetSources.resolveLocalSkillDir(summary, scope)
      if (!directory) throw kitErr('skill_read_failed', `Hub skill '${refId}' has no resolved local directory`, 500, { skillId: refId })
      const allowSymlinks = summary.source === 'agents' || summary.source === 'node'
      for (const refPath of ['SKILL.md', ...summary.references]) {
        if (refPath.startsWith('helmx/')) continue
        files[assertSafeSkillRelativePath(`references/included-skills/${refId}/${refPath}`)] =
          normalizeKitText(readLocalFileInsideSkill(directory, refPath, refId, allowSymlinks))
      }
      includedSkillIds.push(refId)
    }
    return includedSkillIds
  }

  private async exportPlugins(pluginInputs: readonly SkillKitExportPluginInput[], files: Record<string, string>, warnings: string[], check: () => void): Promise<SkillKitPluginEntry[]> {
    const manifestPlugins: SkillKitPluginEntry[] = []
    const installedById = new Map(this.deps.listPlugins().map((p) => [p.id, p]))
    const stagingRoots: string[] = []
    try {
      for (const pluginInput of pluginInputs) {
        const pluginId = pluginInput.id
        const managedRecord = this.deps.assetSources.getManagedPluginRecord(pluginId)
        if (pluginInput.mode === 'reference') {
          const candidate = managedRecord?.source ?? installedById.get(pluginId)?.managed?.source
          const rawRemote = pluginInput.source ?? (candidate && (candidate.kind === 'npm' || candidate.kind === 'git') ? candidate.raw : undefined)
          if (rawRemote === undefined) {
            throw kitErr('plugin_missing_remote_source', `plugin '${pluginId}' has no remote npm:/git: source for 'reference' mode (provide an explicit remote source or choose 'bundle' / 'source' mode)`, 400, { pluginId })
          }
          manifestPlugins.push({ id: pluginId, source: assertRemotePluginSource(rawRemote, 'validation_error') })
          continue
        }

        const sourceDir = await this.resolveInstalledPluginDir(pluginId, managedRecord)
        check()
        if (!sourceDir) throw kitErr('plugin_source_missing', `installed source directory for plugin '${pluginId}' was not found under Hub installed-plugins`, 404, { pluginId })
        const relTarget = `helmx/plugins/${pluginId}`
        if (pluginInput.mode === 'source') {
          collectExportablePluginFiles(files, sourceDir, relTarget, { excludeDirs: SOURCE_EXCLUDED_DIRS })
          manifestPlugins.push({ id: pluginId, path: relTarget })
          continue
        }

        const stagingRoot = join(this.deps.assetSources.getStagingRoot(), `kit-export-${randomUUID()}`)
        stagingRoots.push(stagingRoot)
        const stagingPluginDir = join(stagingRoot, pluginId)
        await mkdir(stagingRoot, { recursive: true })

        check()
        const bundleResult = await this.deps.assetSources.buildPluginStandaloneBundle({ pluginDir: sourceDir, outDir: stagingPluginDir, pluginId, emitGzip: false })
        if (!bundleResult) throw kitErr('unsupported_plugin_bundle', `Current host build provider does not implement buildPluginStandaloneBundle (cannot export plugin '${pluginId}' in bundle mode)`, 501, { pluginId })
        check()
        const doctorReport = await this.deps.assetSources.doctorPluginDir(stagingPluginDir)
        check()
        if (doctorReport && !doctorReport.ok) {
          const first = doctorReport.checks.find((c) => c.error !== undefined)
          const reason = first?.error ? `${first.label}: ${first.error.message}` : 'check failed'
          throw kitErr('plugin_bundle_doctor_failed', `Standalone bundle 4-stage doctor failed for plugin '${pluginId}' (${reason})`, 422, { pluginId, report: doctorReport })
        }
        if (bundleResult.sizeWarning?.trim()) warnings.push(bundleResult.sizeWarning)
        collectExportablePluginFiles(files, stagingPluginDir, relTarget, { excludeDirs: BUNDLE_PLUGIN_EXCLUDED_DIRS, rejectGzip: true })
        manifestPlugins.push({ id: pluginId, path: relTarget })
      }
    } finally {
      for (const dir of stagingRoots) await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
    return manifestPlugins
  }

  private finalizeExport(files: Readonly<Record<string, string>>, warnings: string[], allowSuspectedSecrets: boolean): SkillKitExportResult {
    const sortedKeys = Object.keys(files).sort(compareCodeUnit)
    const totalBytes = sortedKeys.reduce((bytes, key) => bytes + Buffer.byteLength(files[key]!, 'utf8'), 0)
    if (totalBytes > SKILL_KIT_EXPORT_MAX_BYTES) {
      throw kitErr('kit_export_too_large', `Exported skill kit total size (${totalBytes} bytes) exceeds the ${SKILL_KIT_EXPORT_MAX_BYTES}-byte (4 MiB) limit`, 413, { totalBytes, maxBytes: SKILL_KIT_EXPORT_MAX_BYTES })
    }

    // Tier 1 Secret Gate: registered SecretStash secrets (non-bypassable hard red line).
    const secretHitPaths = sortedKeys
      .filter((key) => this.deps.assetSources.containsSecret(key) || this.deps.assetSources.containsSecret(files[key]!))
      .map((key) => this.deps.redact(key))
    if (secretHitPaths.length > 0) {
      throw kitErr('kit_export_secret_detected', `Refusing to export skill kit: registered secret value detected in ${secretHitPaths.join(', ')} (remove secrets before exporting; this guard cannot be bypassed)`, 422, { files: secretHitPaths })
    }

    // Tier 2 Secret Gate: heuristic high-risk patterns (bypassable only with allowSuspectedSecrets: true).
    const suspected = scanSuspectedSecrets(files, sortedKeys).map((f) => ({ ...f, path: this.deps.redact(f.path) }))
    if (suspected.length > 0) {
      if (!allowSuspectedSecrets) {
        const locations = suspected.map((f) => `${f.path}:${f.line} (${f.kind})`).join(', ')
        throw kitErr('kit_export_secret_suspected', `Suspected secret pattern detected in ${locations}; review these files and pass allowSuspectedSecrets: true only if verified as safe examples`, 422, { findings: suspected })
      }
      warnings.push(`allowSuspectedSecrets enabled: bypassed heuristic secret warnings at ${suspected.map((f) => `${f.path}:${f.line}`).join(', ')}`)
    }
    return { files: Object.fromEntries(sortedKeys.map(key => [key, files[key]!])), totalBytes, warnings }
  }

  private async resolveInstalledPluginDir(pluginId: string, managedRecord?: PluginPackageRecord): Promise<string | undefined> {
    const isDir = (dir?: string): boolean => {
      if (!dir) return false
      try { return lstatSync(dir).isDirectory() } catch { return false }
    }
    if (isDir(managedRecord?.installPath)) return managedRecord!.installPath
    const resolved = await this.deps.assetSources.resolvePluginSourceDir(pluginId)
    if (resolved !== undefined) return resolved
    const fallback = join(this.deps.assetSources.getInstalledPluginsDir(), pluginId)
    return isDir(fallback) ? fallback : undefined
  }
}

function assertValidSkillIdOrThrow(id: string, label: string): void {
  try { assertSkillId(id) } catch (err) {
    throw kitErr('validation_error', err instanceof Error ? err.message : `illegal ${label}: ${String(id)}`, 400, { skillId: id })
  }
}

function aggregateKitStatus(
  hasRecordedBaseline: boolean,
  profiles: readonly SkillKitProfileStatusItem[],
  templates: readonly SkillKitTemplateStatusItem[],
  plugins: readonly SkillKitPluginStatusItem[],
): SkillKitStatus {
  if (!hasRecordedBaseline) return profiles.length === 0 && templates.length === 0 && plugins.length === 0 ? 'up_to_date' : 'uninstalled'
  if (
    profiles.some((p) => ATTENTION_STATUSES.has(p.status)) ||
    templates.some((t) => ATTENTION_STATUSES.has(t.status)) ||
    plugins.some((p) => p.status === 'missing' || p.status === 'source_changed' || p.status === 'remote_plugin_path_unsupported' || p.contentChanged === true)
  ) {
    return 'outdated'
  }
  return 'up_to_date'
}

function assertUniqueIds(ids: readonly string[], kind: 'profile' | 'template'): string[] {
  const seen = new Set<string>()
  return ids.map((id) => {
    if (typeof id !== 'string' || !id.trim()) throw kitErr('validation_error', `${kind} id must be a non-empty string`, 400)
    if (seen.has(id)) throw kitErr('kit_duplicate_asset_id', `duplicate ${kind} id in export request: '${id}'`, 400, { kind, id })
    seen.add(id)
    return id
  })
}

function assertUniquePluginInputs(plugins: readonly SkillKitExportPluginInput[]): SkillKitExportPluginInput[] {
  const seen = new Set<string>()
  return plugins.map((item) => {
    if (!isJsonObject(item)) throw kitErr('validation_error', 'each plugin export entry must be an object', 400)
    const id = item['id']
    const mode = item['mode']
    if (typeof id !== 'string' || !isValidExternalPluginId(id)) {
      throw kitErr('validation_error', `invalid external plugin id '${String(id)}' (builtin:/core: plugins cannot be exported)`, 400, { pluginId: String(id) })
    }
    if (typeof mode !== 'string' || !PLUGIN_EXPORT_MODES.has(mode)) {
      throw kitErr('validation_error', `invalid export mode '${String(mode)}' for plugin '${id}' (expected bundle | source | reference)`, 400, { pluginId: id, mode: String(mode) })
    }
    if (seen.has(id)) throw kitErr('kit_duplicate_asset_id', `duplicate plugin id in export request: '${id}'`, 400, { kind: 'plugin', id })
    seen.add(id)
    return omitUndefined({ id, mode: mode as SkillKitExportPluginInput['mode'], source: typeof item['source'] === 'string' ? item['source'] : undefined })
  })
}
