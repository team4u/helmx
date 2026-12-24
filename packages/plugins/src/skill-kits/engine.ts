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
  DEFAULT_PROFILE_ID, GLOBAL_TEMPLATES_MAX_ITEMS, HelmxError,
  SKILL_KIT_EXPORT_MAX_BYTES, SKILL_KIT_FORBIDDEN_PROFILE_FIELDS, SKILL_KIT_MANIFEST_PATH,
  SKILL_KIT_PLUGIN_MODES, SKILL_KIT_SCHEMA_VERSION,
  assertRemotePluginSource, assertSafeKitRelativePath, assertSafeSkillRelativePath, assertSkillId,
  compareCodeUnit, compileValidator, formatValidationIssues, isJsonObject,
  isValidExternalPluginId, isValidModelTierId, isValidProfileId, parseModelTierRef, s,
  validateProfileInput, validatePromptTemplate,
  type HelmxHostKitSyncApi, type HelmxHostProfilesPort,
  type KitsStateFile, type KitSyncScope, type ModelTierSpec, type PluginPackageRecord, type PluginSummary,
  type PortableProfileModelPreset, type PortableProfileSnapshot,
  type PortableTemplateModelPreset, type PortableTemplateSnapshot,
  type Profile, type ProfileStarterPrompt, type PromptTemplate,
  type SkillKitAssetStatus, type SkillKitExportInput, type SkillKitExportPluginInput, type SkillKitExportResult,
  type SkillKitManifest, type SkillKitPluginEntry, type SkillKitPluginStatus, type SkillKitPluginStatusItem,
  type SkillKitProfileEntry, type SkillKitProfileStatusItem, type SkillKitRecordInput, type SkillKitRecordResult,
  type SkillKitStatus, type SkillKitStatusSummary, type SkillKitTemplateStatusItem,
  type SkillKitsStatusResponse, type SkillSummary,
  type SyncedKitPluginRecord, type SyncedKitProfileRecord, type SyncedKitState, type SyncedKitTemplateRecord,
} from '@helmx/protocol'
import { isPathWithin, nativeRealpathSync, readLocalFileBounded, sameCanonicalPath } from '@helmx/env-io'
import { errorMessageOf } from '../shared-helpers.js'

/** Upper bound for any single companion kit file read from a skill directory. */
export const KIT_FILE_MAX_BYTES = 256 * 1024

export interface KitSyncEngineDeps {
  readonly kitSync: HelmxHostKitSyncApi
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
function compact<T extends Record<string, unknown>>(obj: T): T {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v
  return out as T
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

type PortableModelPreset = PortableProfileModelPreset | PortableTemplateModelPreset

function extractModelPreset<P extends PortableModelPreset>(
  src: { model?: string; thinkingLevel?: string; modelScope?: PortableTemplateModelPreset['modelScope'] },
  includeScope: boolean,
): P | undefined {
  const model = src.model || undefined
  const thinkingLevel = src.thinkingLevel || undefined
  const modelScope = includeScope && (model || thinkingLevel) ? src.modelScope : undefined
  const preset = compact({ model, thinkingLevel, modelScope })
  return Object.keys(preset).length > 0 ? (preset as P) : undefined
}

const normalizePortableStarter = (starter: ProfileStarterPrompt): ProfileStarterPrompt =>
  compact({
    label: starter.label.trim(),
    prompt: normalizeKitText(starter.prompt),
    // pinToEmpty defaults to true; omit explicit true so UI save round-trips keep identical digests.
    pinToEmpty: starter.pinToEmpty === false ? false : undefined,
    autoSend: starter.autoSend === true ? true : undefined,
    ...extractModelPreset<PortableTemplateModelPreset>(starter, true),
  })

const toPortableProfileSnapshot = (profile: Profile, system: string): PortableProfileSnapshot =>
  compact({
    id: profile.id,
    system: normalizeKitText(system),
    name: profile.name?.trim() ? profile.name : undefined,
    tags: profile.tags?.length ? [...profile.tags] : undefined,
    // Preserve `skills` tri-state strictly: `undefined` (all enabled) !== `[]` (all disabled).
    skills: profile.skills !== undefined ? [...profile.skills] : undefined,
    starters: profile.starters?.length ? profile.starters.map(normalizePortableStarter) : undefined,
    restrictToCwd: profile.restrictToCwd === true ? true : undefined,
  })

const toPortableTemplateSnapshot = (template: PromptTemplate): PortableTemplateSnapshot =>
  compact({
    id: template.id,
    label: template.label.trim(),
    prompt: normalizeKitText(template.prompt),
    autoSend: template.autoSend === true ? true : undefined,
  })

const presetsEqual = (a?: PortableModelPreset, b?: PortableModelPreset): boolean =>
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
  rootDir: string,
  targetPrefix: string,
  options: { excludeDirs: ReadonlySet<string>; rejectGzip?: boolean },
): Record<string, string> {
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
  const files = walkSafePluginFiles(nativeRealpathSync(rootDir), {
    ...options,
    pathPrefix: targetPrefix,
    symlinkMsg: (rel) => `Refusing to export symlink '${rel}' inside plugin directory`,
    escapeMsg: (rel) => `Plugin file '${rel}' escapes plugin root directory`,
  })
  const collected: Record<string, string> = {}
  for (const item of files) {
    const safeOutRel = assertSafeSkillRelativePath(`${targetPrefix}/${item.rel}`)
    collected[safeOutRel] = decodeUtf8OrThrow(readFileSync(item.abs), safeOutRel)
  }
  return collected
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
const upstreamProfileValidator = compileValidator(s.object({ modelHint: s.optional(s.string()) }, { additionalProperties: true }))
const upstreamTemplatesValidator = compileValidator(
  s.object({ templates: s.array(s.object({ modelHint: s.optional(s.string()) }, { additionalProperties: true }), { maxItems: GLOBAL_TEMPLATES_MAX_ITEMS }) }),
)

function parseSyncedSnapshotMap<TRecord extends { baseDigest: string; base: { id: string }; baseModelPreset?: unknown }>(
  rawMap: Readonly<Record<string, TRecord>>,
  skillId: string,
  section: 'profiles' | 'templates',
): Record<string, TRecord> {
  const out: Record<string, TRecord> = {}
  for (const [assetId, rec] of Object.entries(rawMap)) {
    if (rec.base.id !== assetId) corruptState(`kits['${skillId}'].${section}['${assetId}'].base has invalid snapshot shape`)
    out[assetId] = compact({ baseDigest: rec.baseDigest, base: rec.base, baseModelPreset: rec.baseModelPreset }) as TRecord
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
      plugins[pluginId] = compact({ approvedSourceKey: rec.approvedSourceKey, embeddedDigest: rec.embeddedDigest })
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

interface LoadedPortableAsset<TSnapshot, TPreset extends PortableModelPreset> {
  readonly id: string
  readonly snapshot: TSnapshot
  readonly digest: string
  readonly modelPreset?: TPreset
  readonly modelHint?: string
}
interface LoadedUpstreamProfile extends LoadedPortableAsset<PortableProfileSnapshot, PortableProfileModelPreset> {
  readonly path: string
}
type LoadedUpstreamTemplate = LoadedPortableAsset<PortableTemplateSnapshot, PortableTemplateModelPreset>
interface LoadedUpstreamPlugin {
  readonly id: string
  readonly source?: string
  readonly path?: string
  readonly resolvedPath?: string
  readonly sourceKey: string
  readonly embeddedDigest?: string
  readonly remotePathUnsupported?: boolean
}
interface LoadedKitBundle {
  readonly skillId: string
  readonly skillSource?: 'data' | 'agents' | 'node'
  readonly manifest: SkillKitManifest
  readonly profiles: LoadedUpstreamProfile[]
  readonly templates: LoadedUpstreamTemplate[]
  readonly plugins: LoadedUpstreamPlugin[]
}

type SchemaValidator<T> = { check(v: unknown): v is T; errors(v: unknown): Parameters<typeof formatValidationIssues>[0] }

function parseValidatedJson<T>(
  rawText: string,
  jsonLabel: string,
  schemaLabel: string,
  validator: SchemaValidator<T>,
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

function buildLoadedPortableAsset<TSnapshot, TPreset extends PortableModelPreset>(input: {
  skillId: string
  kind: 'profile' | 'template'
  id: string
  snapshot: TSnapshot
  model?: string
  thinkingLevel?: string
  modelScope?: PortableTemplateModelPreset['modelScope']
  initialHint?: string
}): LoadedPortableAsset<TSnapshot, TPreset> {
  const preset: Record<string, unknown> = {}
  let modelHint = input.initialHint
  if (input.model) {
    const tierId = parseModelTierRef(input.model)
    if (tierId !== undefined) {
      if (!isValidModelTierId(tierId)) {
        throw kitErr('kit_manifest_invalid', `companion ${input.kind} '${input.id}' has invalid tier model reference '${input.model}'`, 400, { skillId: input.skillId, [`${input.kind}Id`]: input.id, model: input.model })
      }
      preset['model'] = input.model
    } else if (modelHint === undefined) {
      // Concrete provider/model refs are host-specific (L2); downgrade to read-only hint instead of auto-syncing.
      modelHint = input.model
    }
  }
  if (input.thinkingLevel) preset['thinkingLevel'] = input.thinkingLevel
  if (input.modelScope !== undefined && (preset['model'] !== undefined || preset['thinkingLevel'] !== undefined)) {
    preset['modelScope'] = input.modelScope
  }
  return compact({
    id: input.id,
    snapshot: input.snapshot,
    digest: computeKitDigest(input.snapshot),
    modelPreset: Object.keys(preset).length > 0 ? (preset as TPreset) : undefined,
    modelHint,
  })
}

function parseKitManifestJson(rawText: string, skillId: string): SkillKitManifest {
  const parsed = parseValidatedJson(rawText, `${SKILL_KIT_MANIFEST_PATH} of skill '${skillId}'`, SKILL_KIT_MANIFEST_PATH, kitManifestValidator, { skillId })
  const version = parsed.version !== undefined ? parsed.version.trim() : undefined
  if (version === '') throw kitErr('kit_manifest_invalid', `${SKILL_KIT_MANIFEST_PATH} version must be a non-empty string`, 400, { skillId })

  const assertNotDup = (seen: Set<string>, kind: 'plugin' | 'profile', id: string): void => {
    if (seen.has(id)) throw kitErr('kit_duplicate_asset_id', `${SKILL_KIT_MANIFEST_PATH} declares duplicate ${kind} id '${id}'`, 400, { skillId, kind, id })
    seen.add(id)
  }

  let plugins: SkillKitPluginEntry[] | undefined
  if (parsed.plugins !== undefined) {
    const seen = new Set<string>()
    plugins = parsed.plugins.map((item, i) => {
      if (!isValidExternalPluginId(item.id)) {
        throw kitErr('kit_manifest_invalid', `plugins[${i}].id '${item.id}' is invalid (must be an external plugin ID; builtin:/core: forbidden)`, 400, { skillId, index: i, pluginId: item.id })
      }
      assertNotDup(seen, 'plugin', item.id)
      const hasSource = item.source !== undefined
      if (hasSource === (item.path !== undefined)) {
        throw kitErr('kit_manifest_invalid', `plugins[${i}] ('${item.id}') must declare exactly one of 'source' or 'path'`, 400, { skillId, pluginId: item.id })
      }
      return hasSource
        ? { id: item.id, source: assertRemotePluginSource(item.source, 'kit_manifest_invalid') }
        : { id: item.id, path: assertSafeKitRelativePath(item.path, `plugins[${i}].path`) }
    })
  }

  let profiles: SkillKitProfileEntry[] | undefined
  if (parsed.profiles !== undefined) {
    const seen = new Set<string>()
    profiles = parsed.profiles.map((item, i) => {
      if (!isValidProfileId(item.id)) throw kitErr('kit_manifest_invalid', `profiles[${i}].id '${item.id}' is not a valid profile ID`, 400, { skillId, index: i, profileId: item.id })
      if (item.id === DEFAULT_PROFILE_ID) throw kitErr('kit_manifest_invalid', `companion kit cannot target reserved default profile '${DEFAULT_PROFILE_ID}'`, 400, { skillId, profileId: item.id })
      assertNotDup(seen, 'profile', item.id)
      return { id: item.id, path: assertSafeKitRelativePath(item.path, `profiles[${i}].path`) }
    })
  }

  return compact({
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
  const cleaned: Record<string, unknown> = { ...obj, id: entry.id }
  const initialHint = raw.modelHint?.trim() || undefined
  delete cleaned['modelHint']

  let validated: Profile
  try {
    validated = validateProfileInput(cleaned)
  } catch (err) {
    throw kitErr('kit_manifest_invalid', `companion profile '${entry.id}' validation failed: ${errorMessageOf(err)}`, 400, { skillId, profileId: entry.id })
  }
  return {
    path: entry.path,
    ...buildLoadedPortableAsset<PortableProfileSnapshot, PortableProfileModelPreset>({
      skillId, kind: 'profile', id: entry.id, snapshot: toPortableProfileSnapshot(validated, systemMdText),
      model: validated.model, thinkingLevel: validated.thinkingLevel, initialHint,
    }),
  }
}

function parseUpstreamTemplatesBundle(skillId: string, templatesPath: string, templatesJsonText: string): LoadedUpstreamTemplate[] {
  const raw = parseValidatedJson(templatesJsonText, `'${templatesPath}'`, `'${templatesPath}'`, upstreamTemplatesValidator, { skillId, path: templatesPath })
  const seenIds = new Set<string>()
  return raw.templates.map((item, i) => {
    const cleaned: Record<string, unknown> = { ...(item as Record<string, unknown>) }
    const initialHint = item.modelHint?.trim() || undefined
    delete cleaned['modelHint']
    const validated = validatePromptTemplate(cleaned, {
      fail: (msg) => { throw kitErr('kit_manifest_invalid', `'${templatesPath}' templates[${i}]: ${msg}`, 400, { skillId, path: templatesPath, index: i }) },
    })
    if (seenIds.has(validated.id)) {
      throw kitErr('kit_duplicate_asset_id', `'${templatesPath}' declares duplicate template id '${validated.id}'`, 400, { skillId, kind: 'template', id: validated.id })
    }
    seenIds.add(validated.id)
    return buildLoadedPortableAsset<PortableTemplateSnapshot, PortableTemplateModelPreset>({
      skillId, kind: 'template', id: validated.id, snapshot: toPortableTemplateSnapshot(validated),
      model: validated.model, thinkingLevel: validated.thinkingLevel, modelScope: validated.modelScope, initialHint,
    })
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

function reconcilePortableAsset<TSnapshot, TPreset extends PortableModelPreset>(input: {
  skillId: string
  upstream: LoadedPortableAsset<TSnapshot, TPreset>
  otherOwner?: string
  baseRec?: { baseDigest: string; base: TSnapshot; baseModelPreset?: TPreset }
  localPresent: boolean
  localSnapshot?: TSnapshot
  localModelPreset?: TPreset
  managedByPlugin?: string
  missingTier?: string
}) {
  const { upstream, otherOwner, baseRec, missingTier, localPresent, localSnapshot, localModelPreset } = input
  if (otherOwner !== undefined && otherOwner !== input.skillId) {
    return compact({
      id: upstream.id, status: 'owned_by_other_kit' as const, ownerSkillId: otherOwner,
      upstream: upstream.snapshot, upstreamModelPreset: upstream.modelPreset, modelHint: upstream.modelHint, missingTier,
    })
  }

  let status: SkillKitAssetStatus
  let modelPresetSyncable: boolean
  if (!baseRec) {
    status = localPresent ? 'unmanaged_collision' : 'uninstalled'
    modelPresetSyncable = !localPresent && upstream.modelPreset !== undefined && missingTier === undefined
  } else if (!localPresent) {
    status = 'deleted_locally'
    modelPresetSyncable = false
  } else {
    const localDigest = localSnapshot !== undefined ? computeKitDigest(localSnapshot) : undefined
    const localChanged = localDigest !== baseRec.baseDigest
    const upstreamChanged = upstream.digest !== baseRec.baseDigest
    const presetChanged = !presetsEqual(upstream.modelPreset, baseRec.baseModelPreset)
    modelPresetSyncable =
      upstream.modelPreset !== undefined && missingTier === undefined && presetsEqual(localModelPreset, baseRec.baseModelPreset)
    status =
      !localChanged && !upstreamChanged
        ? presetChanged && modelPresetSyncable ? 'clean_update' : 'up_to_date'
        : localChanged && !upstreamChanged ? 'local_ahead'
        : !localChanged && upstreamChanged ? 'clean_update' : 'conflict'
  }

  const showLocal = status === 'conflict' || status === 'unmanaged_collision' || status === 'local_ahead'
  return compact({
    id: upstream.id, status, managedByPlugin: input.managedByPlugin, upstream: upstream.snapshot,
    base: status === 'conflict' ? baseRec?.base : undefined,
    local: showLocal ? localSnapshot : undefined,
    upstreamModelPreset: upstream.modelPreset, baseModelPreset: baseRec?.baseModelPreset, localModelPreset,
    modelPresetSyncable: modelPresetSyncable ? (true as const) : undefined,
    modelHint: upstream.modelHint, missingTier,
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
  return compact({
    id: upstream.id, status, source: upstream.source, path: upstream.path, resolvedPath: upstream.resolvedPath,
    sourceKey: upstream.sourceKey, approvedSourceKey: prevPlugin?.approvedSourceKey,
    installedVersion: installed?.version, enabled: installed?.enabled, contentChanged,
  })
}

function buildRecordedAssetMap<TUpstream extends { id: string }, TRecord>(opts: {
  upstreams: readonly TUpstream[]
  explicit?: ReadonlySet<string>
  prev?: Readonly<Record<string, TRecord>>
  resolve: (upstream: TUpstream, prevRec: TRecord | undefined, isExplicit: boolean) => TRecord | undefined
}): Record<string, TRecord> {
  const out: Record<string, TRecord> = {}
  for (const upstream of opts.upstreams) {
    const prevRec = opts.prev?.[upstream.id]
    if (opts.explicit && !opts.explicit.has(upstream.id)) {
      if (prevRec !== undefined) out[upstream.id] = prevRec
      continue
    }
    const nextRec = opts.resolve(upstream, prevRec, opts.explicit !== undefined)
    if (nextRec !== undefined) out[upstream.id] = nextRec
  }
  return out
}

function recordPortableAssets<
  TSnapshot, TPreset extends PortableModelPreset, TLocal,
  TRecord extends { baseDigest: string; base: TSnapshot; baseModelPreset?: TPreset },
>(opts: {
  skillId: string; kind: 'profile' | 'template'; createVerb: 'create' | 'save'
  upstreams: readonly LoadedPortableAsset<TSnapshot, TPreset>[]
  explicit?: ReadonlySet<string>; owners: ReadonlyMap<string, string>
  locals: ReadonlyMap<string, TLocal>; prev?: Readonly<Record<string, TRecord>>
  getManagedBy?: (local: TLocal) => string | undefined
}): Record<string, TRecord> {
  const idField = `${opts.kind}Id`
  return buildRecordedAssetMap({
    upstreams: opts.upstreams, explicit: opts.explicit, prev: opts.prev,
    resolve: (upstream, prevRec, isExplicit) => {
      const otherOwner = opts.owners.get(upstream.id)
      if (otherOwner !== undefined) {
        if (isExplicit) throw kitErr('kit_asset_owned_by_other', `${opts.kind} '${upstream.id}' is already owned by companion kit '${otherOwner}'`, 409, { skillId: opts.skillId, [idField]: upstream.id, ownerSkillId: otherOwner })
        return undefined
      }
      const local = opts.locals.get(upstream.id)
      if (local === undefined) {
        if (isExplicit) throw kitErr('kit_asset_not_installed', `${opts.kind} '${upstream.id}' does not exist locally yet; ${opts.createVerb} it before recording baseline`, 409, { skillId: opts.skillId, [idField]: upstream.id })
        return prevRec // Preserve deleted_locally baseline so future updates never resurrect a user-deleted asset.
      }
      const managedBy = opts.getManagedBy?.(local)
      if (managedBy !== undefined) {
        if (isExplicit) throw kitErr('profile_managed_by_plugin', `profile '${upstream.id}' is managed by '${managedBy}' and cannot be claimed by a kit`, 403, { skillId: opts.skillId, profileId: upstream.id, managedByPlugin: managedBy })
        return undefined
      }
      return compact({ baseDigest: upstream.digest, base: upstream.snapshot, baseModelPreset: upstream.modelPreset }) as TRecord
    },
  })
}

// --- Two-tier secret scanner & export helpers ---

function scanSuspectedSecrets(files: Readonly<Record<string, string>>) {
  const findings: Array<{ readonly path: string; readonly line: number; readonly kind: string }> = []
  for (const relPath of Object.keys(files).sort(compareCodeUnit)) {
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
  src: { model?: string; thinkingLevel?: string; modelScope?: string },
  label: string,
  concretePolicy: 'downgrade' | 'strip',
  warnings: string[],
): void {
  if (src.model) {
    if (parseModelTierRef(src.model) !== undefined) {
      out['model'] = src.model
    } else if (concretePolicy === 'downgrade') {
      out['modelHint'] = src.model
      warnings.push(`${label}: downgraded concrete model '${src.model}' to read-only modelHint (use tier/<id> for portable presets)`)
    } else {
      warnings.push(`${label}: stripped concrete model '${src.model}' (use tier/<id> for portable presets)`)
    }
  }
  if (src.thinkingLevel) out['thinkingLevel'] = src.thinkingLevel
  if (src.modelScope !== undefined && (out['model'] !== undefined || out['thinkingLevel'] !== undefined)) out['modelScope'] = src.modelScope
}

// --- KitSyncEngine ---

export class KitSyncEngine {
  constructor(private readonly deps: KitSyncEngineDeps) {}

  private get statePath(): string {
    return this.deps.kitSync.getKitsStatePath()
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
      templates: new Map((await this.deps.kitSync.listTemplates()).map((t) => [t.id, t])),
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

  private async discoverSkills(scope: KitSyncScope, conversationId?: number): Promise<SkillSummary[]> {
    if (scope.cwd !== undefined && scope.nodeId === undefined) {
      throw kitErr('validation_error', 'cwd requires an explicit nodeId', 400, { cwd: scope.cwd })
    }
    return this.deps.kitSync.listSkills(scope, conversationId)
  }

  private async readProfileSystemSafe(profileId: string): Promise<string> {
    try { return await this.deps.profiles.getSystem(profileId) } catch (err) {
      if (isNotFound(err)) return ''
      throw err
    }
  }

  private async loadKitBundle(skill: SkillSummary, scope: KitSyncScope): Promise<LoadedKitBundle> {
    const localSkillDir = this.deps.kitSync.resolveLocalSkillDir(skill, scope)
    const readKitFile = async (relPath: string): Promise<string> => {
      try {
        if (localSkillDir !== undefined) return readLocalFileInsideSkill(localSkillDir, relPath, skill.id)
        if (scope.nodeId === undefined && scope.conversationId === undefined) throw kitErr('unsupported', 'scoped skill reader is not available for remote kit', 501)
        return await this.deps.kitSync.readRemoteSkillFile(skill, relPath, scope)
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
    return compact({ skillId: skill.id, skillSource: skill.source, manifest, profiles, templates, plugins })
  }

  private resolveMissingTier(modelRef: string | undefined, tiers: Readonly<Record<string, ModelTierSpec>>): string | undefined {
    const tierId = modelRef !== undefined ? parseModelTierRef(modelRef) : undefined
    if (tierId === undefined) return undefined
    const spec = tiers[tierId]
    if (!spec) return tierId
    const slash = spec.model.indexOf('/')
    return slash > 0 && slash < spec.model.length - 1 && this.deps.kitSync.isModelDisabled(spec.model.slice(0, slash), spec.model.slice(slash + 1))
      ? tierId
      : undefined
  }

  /** Scan visible skills containing `helmx/kit.json` and return deterministic reconciliation diffs. */
  async listStatus(scope: KitSyncScope = {}, conversationId?: number): Promise<SkillKitsStatusResponse> {
    const visibleSkills = await this.discoverSkills(scope, conversationId)
    const stateFile = await this.readState()
    const owners = indexKitAssetOwners(stateFile.kits)
    const catalogs = await this.loadLocalCatalogs()
    const registeredTiers = this.deps.kitSync.getRegisteredTiers()

    const kits: SkillKitStatusSummary[] = []
    for (const skill of visibleSkills) {
      if (!this.hasKitCandidate(skill, this.deps.kitSync.resolveLocalSkillDir(skill, scope))) continue
      let bundle: LoadedKitBundle
      try {
        bundle = await this.loadKitBundle(skill, scope)
      } catch (err) {
        kits.push(compact({
          skillId: skill.id, source: skill.source, status: 'invalid_manifest' as const,
          error: this.deps.redact(errorMessageOf(err)), errorCode: err instanceof HelmxError ? err.code : undefined,
          profiles: [], templates: [], plugins: [],
        }))
        continue
      }

      const prevKitState = stateFile.kits[skill.id]
      const reconcileList = async <TSnapshot, TPreset extends PortableModelPreset, TLocal extends { model?: string; thinkingLevel?: string }>(
        upstreams: readonly LoadedPortableAsset<TSnapshot, TPreset>[],
        locals: ReadonlyMap<string, TLocal>,
        ownerMap: ReadonlyMap<string, string>,
        baseMap: Readonly<Record<string, { baseDigest: string; base: TSnapshot; baseModelPreset?: TPreset }>> | undefined,
        includeScope: boolean,
        toSnapshot: (local: TLocal) => Promise<TSnapshot> | TSnapshot,
        getManagedBy?: (local: TLocal) => string | undefined,
      ) => {
        const items = []
        for (const upstream of upstreams) {
          const local = locals.get(upstream.id)
          items.push(reconcilePortableAsset({
            skillId: skill.id, upstream, otherOwner: ownerMap.get(upstream.id), baseRec: baseMap?.[upstream.id],
            localPresent: local !== undefined,
            localSnapshot: local ? await toSnapshot(local) : undefined,
            localModelPreset: local ? extractModelPreset<TPreset>(local, includeScope) : undefined,
            managedByPlugin: local ? getManagedBy?.(local) : undefined,
            missingTier: this.resolveMissingTier(upstream.modelPreset?.model, registeredTiers),
          }))
        }
        return items
      }

      const profileItems: SkillKitProfileStatusItem[] = await reconcileList(
        bundle.profiles, catalogs.profiles, owners.profiles, prevKitState?.profiles, false,
        async (p) => toPortableProfileSnapshot(p, await this.readProfileSystemSafe(p.id)),
        (p) => p.managedByPlugin,
      )
      const templateItems: SkillKitTemplateStatusItem[] = await reconcileList(
        bundle.templates, catalogs.templates, owners.templates, prevKitState?.templates, true,
        (t) => toPortableTemplateSnapshot(t),
      )
      const pluginItems: SkillKitPluginStatusItem[] = bundle.plugins.map((upstream) =>
        reconcilePluginStatusItem({
          skillId: skill.id, nodeId: scope.nodeId, upstream,
          installed: catalogs.plugins.get(upstream.id),
          managedRecord: this.deps.kitSync.getManagedPluginRecord(upstream.id),
          prevPlugin: prevKitState?.plugins[upstream.id],
        }),
      )

      kits.push(compact({
        skillId: skill.id, source: skill.source, version: bundle.manifest.version,
        status: aggregateKitStatus(prevKitState !== undefined, profileItems, templateItems, pluginItems),
        syncedAt: prevKitState?.syncedAt, profiles: profileItems, templates: templateItems, plugins: pluginItems,
      }))
    }
    return { kits: kits.sort((a, b) => compareCodeUnit(a.skillId, b.skillId)) }
  }

  /** Verify disk state and advance (or remove) baseline records for a companion kit in `kits-state.json`. */
  async recordKit(input: SkillKitRecordInput, conversationId?: number): Promise<SkillKitRecordResult> {
    this.deps.kitSync.assertWritable()
    assertValidSkillIdOrThrow(input.id, 'skill id')

    if (input.remove === true) {
      await this.deps.withFileLock(this.statePath, async () => {
        const stateFile = await this.readStateUnlocked()
        if (Object.hasOwn(stateFile.kits, input.id)) {
          delete stateFile.kits[input.id]
          await this.writeState(stateFile)
        }
      })
      return { ok: true, skillId: input.id, removed: true }
    }

    const scope: KitSyncScope = compact({ nodeId: input.nodeId, cwd: input.cwd, conversationId: input.conversationId })
    const skill = (await this.discoverSkills(scope, conversationId)).find((s) => s.id === input.id)
    if (!skill) throw kitErr('not_found', `skill '${input.id}' not found`, 404, { skillId: input.id })
    if (!this.hasKitCandidate(skill, this.deps.kitSync.resolveLocalSkillDir(skill, scope))) {
      throw kitErr('not_found', `skill '${input.id}' does not contain a companion kit (${SKILL_KIT_MANIFEST_PATH})`, 404, { skillId: input.id })
    }

    const bundle = await this.loadKitBundle(skill, scope)
    const declaredChecks: ReadonlyArray<['profile' | 'template' | 'plugin', readonly string[] | undefined, Set<string>]> = [
      ['profile', input.profiles, new Set(bundle.profiles.map((p) => p.id))],
      ['template', input.templates, new Set(bundle.templates.map((t) => t.id))],
      ['plugin', input.plugins, new Set(bundle.plugins.map((p) => p.id))],
    ]
    for (const [kind, ids, valid] of declaredChecks) {
      for (const id of ids ?? []) {
        if (!valid.has(id)) throw kitErr('validation_error', `${kind} '${id}' is not declared in '${input.id}' ${SKILL_KIT_MANIFEST_PATH}`, 400, { skillId: input.id, [`${kind}Id`]: id })
      }
    }

    const catalogs = await this.loadLocalCatalogs()
    const toSet = (ids?: readonly string[]) => (ids !== undefined ? new Set(ids) : undefined)

    const nextState = await this.deps.withFileLock(this.statePath, async () => {
      const stateFile = await this.readStateUnlocked()
      const prevKit = stateFile.kits[input.id]
      const owners = indexKitAssetOwners(stateFile.kits, input.id)

      const updated: SyncedKitState = {
        skillId: input.id,
        syncedAt: (this.deps.now ?? Date.now)(),
        profiles: recordPortableAssets({
          skillId: input.id, kind: 'profile', createVerb: 'create', upstreams: bundle.profiles,
          explicit: toSet(input.profiles), owners: owners.profiles, locals: catalogs.profiles, prev: prevKit?.profiles,
          getManagedBy: (p) => p.managedByPlugin,
        }),
        templates: recordPortableAssets({
          skillId: input.id, kind: 'template', createVerb: 'save', upstreams: bundle.templates,
          explicit: toSet(input.templates), owners: owners.templates, locals: catalogs.templates, prev: prevKit?.templates,
        }),
        plugins: buildRecordedAssetMap<LoadedUpstreamPlugin, SyncedKitPluginRecord>({
          upstreams: bundle.plugins, explicit: toSet(input.plugins), prev: prevKit?.plugins,
          resolve: (upstream, _prevRec, isExplicit) => {
            if (upstream.remotePathUnsupported) {
              if (isExplicit) throw kitErr('remote_plugin_path_unsupported', `plugin '${upstream.id}' uses embedded path '${upstream.path}' on a remote node and cannot be recorded as installed from Hub`, 400, { skillId: input.id, pluginId: upstream.id })
              return undefined
            }
            if (!catalogs.plugins.has(upstream.id)) {
              if (isExplicit) throw kitErr('kit_plugin_not_installed', `plugin '${upstream.id}' is not installed on Hub yet; install it before recording baseline`, 409, { skillId: input.id, pluginId: upstream.id })
              return undefined
            }
            return compact({ approvedSourceKey: upstream.sourceKey, embeddedDigest: upstream.embeddedDigest })
          },
        }),
      }
      stateFile.kits[input.id] = updated
      await this.writeState(stateFile)
      return updated
    })

    return { ok: true, skillId: input.id, state: nextState }
  }

  /**
   * Sanitize local profiles, global prompt templates, and external plugins (`bundle` / `source` / `reference`)
   * into a pure UTF-8 file map guarded by `SecretStash` hard blocking, heuristic detection, and a 4 MiB cap.
   */
  async exportKit(input: SkillKitExportInput): Promise<SkillKitExportResult> {
    if (!isJsonObject(input)) throw kitErr('validation_error', 'kit export input must be a JSON object', 400)
    assertValidSkillIdOrThrow(input.skillId, 'skillId')

    const files: Record<string, string> = {}
    const warnings: string[] = []
    const profileIds = assertUniqueIds(input.profiles ?? [], 'profile')
    const templateIds = assertUniqueIds(input.templates ?? [], 'template')
    const pluginInputs = assertUniquePluginInputs(input.plugins ?? [])

    const { manifestProfiles, referencedSkillIds } = await this.exportProfiles(
      input.skillId, profileIds, input.includeReferencedSkills === true, files, warnings,
    )
    const manifestTemplatesPath = await this.exportTemplates(templateIds, files, warnings)
    const includedSkillIds =
      input.includeReferencedSkills === true && referencedSkillIds.size > 0
        ? await this.bundleReferencedSkills(referencedSkillIds, files, warnings)
        : []
    const manifestPlugins = await this.exportPlugins(pluginInputs, files, warnings)

    const manifest: SkillKitManifest = compact({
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

      const exported: Record<string, unknown> = compact({
        id: profile.id, name: profile.name?.trim() ? profile.name : undefined,
        tags: profile.tags?.length ? [...profile.tags] : undefined,
        skills: profile.skills !== undefined ? [...profile.skills] : undefined,
        restrictToCwd: profile.restrictToCwd === true ? true : undefined,
      })
      if (includeReferencedSkills && profile.skills) {
        for (const refId of profile.skills) if (refId !== skillId) referencedSkillIds.add(refId)
      }
      if (profile.starters?.length) {
        exported['starters'] = profile.starters.map((starter) => {
          const out: Record<string, unknown> = compact({
            label: starter.label.trim(), prompt: normalizeKitText(starter.prompt),
            pinToEmpty: starter.pinToEmpty === false ? false : undefined,
            autoSend: starter.autoSend === true ? true : undefined,
          })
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
    const templateById = new Map((await this.deps.kitSync.listTemplates()).map((t) => [t.id, t]))
    const exportedTemplates = templateIds.map((templateId) => {
      const tpl = templateById.get(templateId)
      if (!tpl) throw kitErr('not_found', `template not found: ${templateId}`, 404, { templateId })
      const out: Record<string, unknown> = compact({
        id: tpl.id, label: tpl.label.trim(), prompt: normalizeKitText(tpl.prompt),
        autoSend: tpl.autoSend === true ? true : undefined,
      })
      applyExportedModelFields(out, tpl, `template '${templateId}'`, 'downgrade', warnings)
      return out
    })
    const path = 'helmx/templates/templates.json'
    files[path] = `${JSON.stringify({ templates: exportedTemplates }, null, 2)}\n`
    return path
  }

  private async bundleReferencedSkills(referencedSkillIds: ReadonlySet<string>, files: Record<string, string>, warnings: string[]): Promise<string[]> {
    if (referencedSkillIds.size === 0) return []
    const scope: KitSyncScope = {}
    const hubSkillById = new Map((await this.discoverSkills(scope)).map((skill) => [skill.id, skill]))
    const includedSkillIds: string[] = []
    for (const refId of [...referencedSkillIds].sort(compareCodeUnit)) {
      const summary = hubSkillById.get(refId)
      if (!summary) { warnings.push(`referenced skill '${refId}' was not found on Hub and was omitted`); continue }
      if (summary.managedByPlugin !== undefined) continue
      const directory = this.deps.kitSync.resolveLocalSkillDir(summary, scope)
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

  private async exportPlugins(pluginInputs: readonly SkillKitExportPluginInput[], files: Record<string, string>, warnings: string[]): Promise<SkillKitPluginEntry[]> {
    const manifestPlugins: SkillKitPluginEntry[] = []
    const installedById = new Map(this.deps.listPlugins().map((p) => [p.id, p]))
    const stagingRoots: string[] = []
    try {
      for (const pluginInput of pluginInputs) {
        const pluginId = pluginInput.id
        const managedRecord = this.deps.kitSync.getManagedPluginRecord(pluginId)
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
        if (!sourceDir) throw kitErr('plugin_source_missing', `installed source directory for plugin '${pluginId}' was not found under Hub installed-plugins`, 404, { pluginId })
        const relTarget = `helmx/plugins/${pluginId}`
        if (pluginInput.mode === 'source') {
          Object.assign(files, collectExportablePluginFiles(sourceDir, relTarget, { excludeDirs: SOURCE_EXCLUDED_DIRS }))
          manifestPlugins.push({ id: pluginId, path: relTarget })
          continue
        }

        const stagingRoot = join(this.deps.kitSync.getStagingRoot(), `kit-export-${randomUUID()}`)
        stagingRoots.push(stagingRoot)
        const stagingPluginDir = join(stagingRoot, pluginId)
        await mkdir(stagingRoot, { recursive: true })

        const bundleResult = await this.deps.kitSync.buildPluginStandaloneBundle({ pluginDir: sourceDir, outDir: stagingPluginDir, pluginId, emitGzip: false })
        if (!bundleResult) throw kitErr('unsupported_plugin_bundle', `Current host build provider does not implement buildPluginStandaloneBundle (cannot export plugin '${pluginId}' in bundle mode)`, 501, { pluginId })
        const doctorReport = await this.deps.kitSync.doctorPluginDir(stagingPluginDir)
        if (doctorReport && !doctorReport.ok) {
          const first = doctorReport.checks.find((c) => c.error !== undefined)
          const reason = first?.error ? `${first.label}: ${first.error.message}` : 'check failed'
          throw kitErr('plugin_bundle_doctor_failed', `Standalone bundle 4-stage doctor failed for plugin '${pluginId}' (${reason})`, 422, { pluginId, report: doctorReport })
        }
        if (bundleResult.sizeWarning?.trim()) warnings.push(bundleResult.sizeWarning)
        Object.assign(files, collectExportablePluginFiles(stagingPluginDir, relTarget, { excludeDirs: BUNDLE_PLUGIN_EXCLUDED_DIRS, rejectGzip: true }))
        manifestPlugins.push({ id: pluginId, path: relTarget })
      }
    } finally {
      for (const dir of stagingRoots) await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
    return manifestPlugins
  }

  private finalizeExport(files: Readonly<Record<string, string>>, warnings: string[], allowSuspectedSecrets: boolean): SkillKitExportResult {
    const sortedKeys = Object.keys(files).sort(compareCodeUnit)
    const sortedFiles: Record<string, string> = {}
    let totalBytes = 0
    for (const key of sortedKeys) {
      totalBytes += Buffer.byteLength(files[key]!, 'utf8')
      sortedFiles[key] = files[key]!
    }
    if (totalBytes > SKILL_KIT_EXPORT_MAX_BYTES) {
      throw kitErr('kit_export_too_large', `Exported skill kit total size (${totalBytes} bytes) exceeds the ${SKILL_KIT_EXPORT_MAX_BYTES}-byte (4 MiB) limit`, 413, { totalBytes, maxBytes: SKILL_KIT_EXPORT_MAX_BYTES })
    }

    // Tier 1 Secret Gate: registered SecretStash secrets (non-bypassable hard red line).
    const secretHitPaths = sortedKeys
      .filter((key) => this.deps.kitSync.containsSecret(key) || this.deps.kitSync.containsSecret(sortedFiles[key]!))
      .map((key) => this.deps.redact(key))
    if (secretHitPaths.length > 0) {
      throw kitErr('kit_export_secret_detected', `Refusing to export skill kit: registered secret value detected in ${secretHitPaths.join(', ')} (remove secrets before exporting; this guard cannot be bypassed)`, 422, { files: secretHitPaths })
    }

    // Tier 2 Secret Gate: heuristic high-risk patterns (bypassable only with allowSuspectedSecrets: true).
    const suspected = scanSuspectedSecrets(sortedFiles).map((f) => ({ ...f, path: this.deps.redact(f.path) }))
    if (suspected.length > 0) {
      if (!allowSuspectedSecrets) {
        const locations = suspected.map((f) => `${f.path}:${f.line} (${f.kind})`).join(', ')
        throw kitErr('kit_export_secret_suspected', `Suspected secret pattern detected in ${locations}; review these files and pass allowSuspectedSecrets: true only if verified as safe examples`, 422, { findings: suspected })
      }
      warnings.push(`allowSuspectedSecrets enabled: bypassed heuristic secret warnings at ${suspected.map((f) => `${f.path}:${f.line}`).join(', ')}`)
    }
    return { files: sortedFiles, totalBytes, warnings }
  }

  private async resolveInstalledPluginDir(pluginId: string, managedRecord?: PluginPackageRecord): Promise<string | undefined> {
    const isDir = (dir?: string): boolean => {
      if (!dir) return false
      try { return lstatSync(dir).isDirectory() } catch { return false }
    }
    if (isDir(managedRecord?.installPath)) return managedRecord!.installPath
    const resolved = await this.deps.kitSync.resolvePluginSourceDir(pluginId)
    if (resolved !== undefined) return resolved
    const fallback = join(this.deps.kitSync.getInstalledPluginsDir(), pluginId)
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
    return compact({ id, mode: mode as SkillKitExportPluginInput['mode'], source: typeof item['source'] === 'string' ? item['source'] : undefined })
  })
}
