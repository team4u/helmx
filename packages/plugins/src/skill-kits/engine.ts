/**
 * Companion Skill Kit engine (`builtin:skill-kits`): `helmx/kit.json` manifest parsing, baseline ledger
 * reconciliation (`<dataDir>/kits-state.json`), and sanitized three-mode export (`bundle` / `source` /
 * `reference`) with the two-tier secret gate (`SecretStash.containsSecret` hard block + heuristic suspected gate).
 *
 * Policy lives here; every kernel-owned fact (paths, skill directories, catalogs, plugin records, build /
 * doctor ports, tiers, SecretStash probe, writability guard) arrives through `KitSyncEngineDeps`, which the
 * plugin wires from `ctx.host`. File reads inside skill directories keep their own containment guards
 * (symlink refusal, realpath containment, per-file size cap) because kit bundles are read from disk directly.
 */
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync, realpathSync, type Stats } from 'node:fs'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { join, sep } from 'node:path'
import {
  GLOBAL_TEMPLATES_MAX_ITEMS,
  HelmxError,
  SKILL_KIT_EXPORT_MAX_BYTES,
  SKILL_KIT_FORBIDDEN_PROFILE_FIELDS,
  SKILL_KIT_MANIFEST_PATH,
  SKILL_KIT_PLUGIN_MODES,
  SKILL_KIT_SCHEMA_VERSION,
  assertRemotePluginSource,
  assertSafeKitRelativePath,
  assertSafeSkillRelativePath,
  assertSkillId,
  compareCodeUnit,
  compileValidator,
  formatValidationIssues,
  isJsonObject,
  isValidExternalPluginId,
  isValidModelTierId,
  isValidProfileId,
  parseModelTierRef,
  s,
  type HelmxHostKitSyncApi,
  type KitsStateFile,
  type KitSyncScope,
  type ModelTierSpec,
  type PluginPackageRecord,
  type PluginSummary,
  type PortableProfileModelPreset,
  type PortableProfileSnapshot,
  type PortableTemplateModelPreset,
  type PortableTemplateSnapshot,
  type Profile,
  type ProfileStarterPrompt,
  type PromptTemplate,
  type SkillKitAssetStatus,
  type SkillKitExportInput,
  type SkillKitExportPluginInput,
  type SkillKitExportResult,
  type SkillKitManifest,
  type SkillKitPluginEntry,
  type SkillKitPluginStatus,
  type SkillKitPluginStatusItem,
  type SkillKitProfileEntry,
  type SkillKitProfileStatusItem,
  type SkillKitRecordInput,
  type SkillKitRecordResult,
  type SkillKitStatus,
  type SkillKitStatusSummary,
  type SkillKitTemplateStatusItem,
  type SkillKitsStatusResponse,
  type SkillSummary,
  type SyncedKitPluginRecord,
  type SyncedKitProfileRecord,
  type SyncedKitState,
  type SyncedKitTemplateRecord,
} from '@helmx/protocol'
import { DEFAULT_PROFILE_ID, validateProfileInput, validatePromptTemplate } from '@helmx/protocol'
import type { HelmxHostProfilesPort, HelmxHostSkillsPort } from '@helmx/protocol'

/** Upper bound for any single companion kit file read from a skill directory (mirrors the Hub SkillService per-file limit). */
export const KIT_FILE_MAX_BYTES = 256 * 1024

/**
 * Kernel-owned facts and mechanisms the companion kit engine consumes (all reached through `ctx.host`).
 * `kitSync` is the kernel's narrow coordinate port; the remaining members are existing host ports so the
 * engine stays testable with plain stubs and never touches kernel internals.
 */
export interface KitSyncEngineDeps {
  readonly kitSync: HelmxHostKitSyncApi
  readonly profiles: Pick<HelmxHostProfilesPort, 'list' | 'get' | 'getSystem'>
  /** Hub skill catalog used to bundle referenced custom skills on export. */
  readonly skills: Pick<HelmxHostSkillsPort, 'list' | 'readFile'>
  readonly listPlugins: () => ReadonlyArray<PluginSummary>
  readonly redact: (text: string) => string
  readonly withFileLock: <T>(path: string, fn: () => Promise<T>) => Promise<T>
  readonly atomicWriteFile: (path: string, content: string) => Promise<void>
  readonly now?: () => number
}

const FORBIDDEN_PROFILE_FIELD_SET: ReadonlySet<string> = new Set(SKILL_KIT_FORBIDDEN_PROFILE_FIELDS)
const PLUGIN_EXPORT_MODE_SET: ReadonlySet<string> = new Set(SKILL_KIT_PLUGIN_MODES)
const SOURCE_EXCLUDED_DIRS: ReadonlySet<string> = new Set([
  'node_modules',
  '.git',
  '.helmx',
  'dist',
  'dist-client',
  '__pycache__',
])

const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true })

interface SuspectedSecretFinding {
  readonly path: string
  readonly line: number
  readonly kind: string
}

const SUSPECTED_SECRET_PATTERNS: ReadonlyArray<{ readonly kind: string; readonly regex: RegExp }> = [
  { kind: 'pem_private_key', regex: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/ },
  { kind: 'sk_token', regex: /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{3,}/ },
  { kind: 'github_token', regex: /(?<![A-Za-z0-9_-])gh[pousr]_[A-Za-z0-9_]{3,}/ },
  { kind: 'github_pat', regex: /(?<![A-Za-z0-9_-])github_pat_[A-Za-z0-9_]{3,}/ },
  { kind: 'slack_token', regex: /(?<![A-Za-z0-9_-])xox[baprs]-[A-Za-z0-9-]{3,}/ },
  { kind: 'aws_access_key', regex: /(?<![A-Za-z0-9_-])AKIA[0-9A-Z]{16}\b/ },
  { kind: 'google_api_key', regex: /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{20,}/ },
]

// ---------------------------------------------------------------------------
// Canonical JSON & portable normalization helpers
// ---------------------------------------------------------------------------

/** Normalize CRLF/CR line endings to LF so cross-platform/Web edits produce identical canonical digests. */
export function normalizeKitText(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (typeof value === 'string') return normalizeKitText(value)
  if (Array.isArray(value)) return value.map(canonicalizeJsonValue)
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>
    const keys = Object.keys(obj).sort(compareCodeUnit)
    const out: Record<string, unknown> = {}
    for (const key of keys) {
      const prop = obj[key]
      if (prop === undefined) continue
      out[key] = canonicalizeJsonValue(prop)
    }
    return out
  }
  return value
}

/** Deterministic UTF-16 code-unit key-ordered JSON string with LF line endings. */
export function canonicalKitJson(value: unknown): string {
  return JSON.stringify(canonicalizeJsonValue(value))
}

/** Compute SHA-256 hex digest over canonical JSON serialization. */
export function computeKitDigest(value: unknown): string {
  return createHash('sha256').update(canonicalKitJson(value), 'utf8').digest('hex')
}

function normalizePortableStarter(starter: ProfileStarterPrompt): ProfileStarterPrompt {
  const out: ProfileStarterPrompt = {
    label: starter.label.trim(),
    prompt: normalizeKitText(starter.prompt),
  }
  // pinToEmpty defaults to true; omit explicit true so UI save round-trips keep identical digests.
  if (starter.pinToEmpty === false) out.pinToEmpty = false
  if (starter.autoSend === true) out.autoSend = true
  if (starter.model !== undefined && starter.model !== '') out.model = starter.model
  if (starter.thinkingLevel !== undefined && starter.thinkingLevel !== '') out.thinkingLevel = starter.thinkingLevel
  if (starter.modelScope !== undefined && (out.model !== undefined || out.thinkingLevel !== undefined)) {
    out.modelScope = starter.modelScope
  }
  return out
}

function toPortableProfileSnapshot(profile: Profile, system: string): PortableProfileSnapshot {
  const out: PortableProfileSnapshot = {
    id: profile.id,
    system: normalizeKitText(system),
  }
  if (profile.name !== undefined && profile.name.trim() !== '') out.name = profile.name
  if (profile.tags !== undefined && profile.tags.length > 0) out.tags = [...profile.tags]
  // Preserve `skills` tri-state strictly: `undefined` (all enabled) !== `[]` (all disabled).
  if (profile.skills !== undefined) out.skills = [...profile.skills]
  if (profile.starters !== undefined && profile.starters.length > 0) {
    out.starters = profile.starters.map(normalizePortableStarter)
  }
  if (profile.restrictToCwd === true) out.restrictToCwd = true
  return out
}

function toPortableTemplateSnapshot(template: PromptTemplate): PortableTemplateSnapshot {
  const out: PortableTemplateSnapshot = {
    id: template.id,
    label: template.label.trim(),
    prompt: normalizeKitText(template.prompt),
  }
  if (template.autoSend === true) out.autoSend = true
  return out
}

function extractLocalProfileModelPreset(profile: Profile): PortableProfileModelPreset | undefined {
  const preset: PortableProfileModelPreset = {}
  if (profile.model !== undefined && profile.model !== '') preset.model = profile.model
  if (profile.thinkingLevel !== undefined && profile.thinkingLevel !== '') preset.thinkingLevel = profile.thinkingLevel
  return Object.keys(preset).length > 0 ? preset : undefined
}

function extractLocalTemplateModelPreset(template: PromptTemplate): PortableTemplateModelPreset | undefined {
  const preset: PortableTemplateModelPreset = {}
  if (template.model !== undefined && template.model !== '') preset.model = template.model
  if (template.thinkingLevel !== undefined && template.thinkingLevel !== '') preset.thinkingLevel = template.thinkingLevel
  if (template.modelScope !== undefined && (preset.model !== undefined || preset.thinkingLevel !== undefined)) {
    preset.modelScope = template.modelScope
  }
  return Object.keys(preset).length > 0 ? preset : undefined
}

function presetsEqual(
  a: PortableProfileModelPreset | PortableTemplateModelPreset | undefined,
  b: PortableProfileModelPreset | PortableTemplateModelPreset | undefined,
): boolean {
  return canonicalKitJson(a ?? {}) === canonicalKitJson(b ?? {})
}

/**
 * Shared Profile / Template reconcile verdict against the kit's last-synced base record.
 * `localPresent` / digests / presets describe the local copy; `missingTier` blocks preset sync.
 */
function deriveKitAssetStatus(input: {
  baseRec: { baseDigest: string; baseModelPreset?: PortableProfileModelPreset | PortableTemplateModelPreset } | undefined
  localPresent: boolean
  localDigest: string | undefined
  upstreamDigest: string
  upstreamPreset: PortableProfileModelPreset | PortableTemplateModelPreset | undefined
  localPreset: PortableProfileModelPreset | PortableTemplateModelPreset | undefined
  missingTier: string | undefined
}): { status: SkillKitAssetStatus; modelPresetSyncable: boolean } {
  const { baseRec, localPresent, localDigest, upstreamDigest, upstreamPreset, localPreset, missingTier } = input
  if (baseRec === undefined) {
    if (!localPresent) {
      return {
        status: 'uninstalled',
        modelPresetSyncable: upstreamPreset !== undefined && missingTier === undefined,
      }
    }
    return { status: 'unmanaged_collision', modelPresetSyncable: false }
  }
  if (!localPresent) return { status: 'deleted_locally', modelPresetSyncable: false }

  const localChanged = localDigest !== baseRec.baseDigest
  const upstreamChanged = upstreamDigest !== baseRec.baseDigest
  const presetChanged = !presetsEqual(upstreamPreset, baseRec.baseModelPreset)
  const localPresetUnmodified = presetsEqual(localPreset, baseRec.baseModelPreset)
  const modelPresetSyncable = upstreamPreset !== undefined && missingTier === undefined && localPresetUnmodified

  let status: SkillKitAssetStatus
  if (!localChanged && !upstreamChanged) {
    status = presetChanged && modelPresetSyncable ? 'clean_update' : 'up_to_date'
  } else if (localChanged && !upstreamChanged) {
    status = 'local_ahead'
  } else if (!localChanged && upstreamChanged) {
    status = 'clean_update'
  } else {
    status = 'conflict'
  }
  return { status, modelPresetSyncable }
}

// ---------------------------------------------------------------------------
// Local filesystem containment & safe readers
// ---------------------------------------------------------------------------

function isWithin(child: string, parent: string): boolean {
  if (child === parent) return true
  return child.startsWith(parent + sep)
}

function safeRealpathOrUndefined(targetPath: string): string | undefined {
  try {
    return realpathSync(targetPath)
  } catch {
    return undefined
  }
}

function walkSafeSkillPath(
  skillDir: string,
  relPath: string,
  skillId: string,
  kind: 'dir' | 'file',
): { readonly current: string; readonly lastStat: Stats; readonly targetReal: string } {
  let rootStat: Stats
  try {
    rootStat = lstatSync(skillDir)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new KitFileNotFoundError(kind === 'file' ? join(skillDir, relPath) : skillDir)
    }
    throw err
  }
  if (rootStat.isSymbolicLink()) {
    throw new HelmxError(
      'skill_path_escape',
      `skill directory '${skillId}' is a symlink; refusing to read companion kit`,
      403,
      kind === 'file' ? { skillId, path: relPath } : { skillId },
    )
  }
  if (kind === 'dir' && !rootStat.isDirectory()) {
    throw new HelmxError('kit_manifest_invalid', `skill target '${skillId}' is not a directory`, 400, { skillId })
  }
  const skillDirReal = realpathSync(skillDir)
  let current = skillDir
  let lastStat: Stats | undefined
  for (const seg of relPath.split('/')) {
    current = join(current, seg)
    try {
      lastStat = lstatSync(current)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        if (kind === 'file') throw new KitFileNotFoundError(current)
        throw new HelmxError(
          'kit_manifest_invalid',
          `companion kit directory '${relPath}' does not exist in skill '${skillId}'`,
          400,
          { skillId, path: relPath },
        )
      }
      throw err
    }
    if (lastStat.isSymbolicLink()) {
      throw new HelmxError(
        'skill_path_escape',
        `companion kit ${kind === 'file' ? 'file' : 'path'} '${relPath}' traverses a symlink in skill '${skillId}'`,
        403,
        { skillId, path: relPath },
      )
    }
  }
  const expectedOk = kind === 'dir' ? lastStat?.isDirectory() === true : lastStat?.isFile() === true
  if (lastStat === undefined || !expectedOk) {
    throw new HelmxError(
      'kit_manifest_invalid',
      `companion kit path '${relPath}' is not a ${kind === 'dir' ? 'directory' : 'regular file'} in skill '${skillId}'`,
      400,
      { skillId, path: relPath },
    )
  }
  const targetReal = realpathSync(current)
  if (!isWithin(targetReal, skillDirReal)) {
    throw new HelmxError(
      'skill_path_escape',
      `companion kit ${kind === 'dir' ? 'directory' : 'file'} '${relPath}' escapes skill directory '${skillId}'`,
      403,
      { skillId, path: relPath },
    )
  }
  return { current, lastStat, targetReal }
}

function assertLocalDirInsideSkill(skillDir: string, relDir: string, skillId: string): string {
  return walkSafeSkillPath(skillDir, relDir, skillId, 'dir').targetReal
}

function readLocalFileInsideSkill(skillDir: string, relPath: string, skillId: string): string {
  const safeRel = assertSafeSkillRelativePath(relPath)
  const { current, lastStat } = walkSafeSkillPath(skillDir, safeRel, skillId, 'file')
  const assertWithinCap = (size: number): void => {
    if (size > KIT_FILE_MAX_BYTES) {
      throw new HelmxError(
        'skill_file_too_large',
        `companion kit file '${skillId}/${safeRel}' exceeds ${KIT_FILE_MAX_BYTES} bytes`,
        413,
        { skillId, path: safeRel, size, maxBytes: KIT_FILE_MAX_BYTES },
      )
    }
  }
  assertWithinCap(lastStat.size)
  const buf = readFileSync(current)
  assertWithinCap(buf.byteLength)
  return buf.toString('utf8')
}

const EMBEDDED_PLUGIN_EXCLUDED_DIRS: ReadonlySet<string> = new Set(['node_modules', '__pycache__'])
const BUNDLE_PLUGIN_EXCLUDED_DIRS: ReadonlySet<string> = new Set(['node_modules', '.git', '__pycache__'])

function walkSafePluginFiles(
  rootReal: string,
  opts: {
    excludeDirs: ReadonlySet<string>
    rejectGzip?: boolean
    pathPrefix: string
    symlinkMessage: (rel: string) => string
    escapeMessage: (rel: string) => string
    errorMeta?: Record<string, unknown>
  },
): Array<{ readonly rel: string; readonly abs: string }> {
  const entriesList: Array<{ rel: string; abs: string }> = []
  const walk = (dir: string, prefix: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true })
    entries.sort((a, b) => compareCodeUnit(a.name, b.name))
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      const abs = join(dir, entry.name)
      const st = lstatSync(abs)
      const fullPath = `${opts.pathPrefix}/${rel}`
      if (st.isSymbolicLink()) {
        throw new HelmxError('skill_path_escape', opts.symlinkMessage(rel), 403, { ...opts.errorMeta, path: fullPath })
      }
      if (st.isDirectory()) {
        if (!opts.excludeDirs.has(entry.name)) walk(abs, rel)
      } else if (st.isFile()) {
        if (entry.name.endsWith('.gz')) {
          if (opts.rejectGzip) {
            throw new HelmxError(
              'kit_export_binary_file',
              `Bundle output unexpectedly emitted binary .gz artifact '${rel}' (emitGzip must be false)`,
              422,
              { path: fullPath },
            )
          }
          continue
        }
        if (!isWithin(realpathSync(abs), rootReal)) {
          throw new HelmxError('skill_path_escape', opts.escapeMessage(rel), 403, { ...opts.errorMeta, path: fullPath })
        }
        entriesList.push({ rel, abs })
      }
    }
  }
  walk(rootReal, '')
  entriesList.sort((a, b) => compareCodeUnit(a.rel, b.rel))
  return entriesList
}

/**
 * Verify an embedded local plugin directory contains no symlinks and compute a deterministic SHA-256
 * digest over its relevant files so upstream code edits surface as `contentChanged: true`.
 */
function hashAndVerifyEmbeddedPluginDir(pluginDirReal: string, skillId: string, relDir: string): string {
  const files = walkSafePluginFiles(pluginDirReal, {
    excludeDirs: EMBEDDED_PLUGIN_EXCLUDED_DIRS,
    pathPrefix: relDir,
    symlinkMessage: (rel) => `embedded plugin directory '${relDir}' in skill '${skillId}' contains symlink '${rel}'`,
    escapeMessage: (rel) => `embedded plugin file '${rel}' escapes '${relDir}' in skill '${skillId}'`,
    errorMeta: { skillId },
  })
  const hash = createHash('sha256')
  for (const item of files) {
    hash.update(item.rel, 'utf8')
    hash.update('\0', 'utf8')
    hash.update(readFileSync(item.abs))
    hash.update('\0', 'utf8')
  }
  return hash.digest('hex')
}

function decodeUtf8OrThrow(buf: Buffer, relPath: string): string {
  if (buf.includes(0)) {
    throw new HelmxError(
      'kit_export_binary_file',
      `Exported kit file '${relPath}' contains binary NUL bytes (only UTF-8 text files are allowed in skill kits)`,
      422,
      { path: relPath },
    )
  }
  try {
    return UTF8_FATAL_DECODER.decode(buf)
  } catch {
    throw new HelmxError('kit_export_binary_file', `Exported kit file '${relPath}' is not valid UTF-8 text`, 422, {
      path: relPath,
    })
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
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new HelmxError('plugin_source_missing', `Plugin directory does not exist: ${rootDir}`, 404)
    }
    throw err
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new HelmxError('skill_path_escape', `Plugin directory is invalid or a symlink: ${rootDir}`, 403)
  }
  const files = walkSafePluginFiles(realpathSync(rootDir), {
    excludeDirs: options.excludeDirs,
    rejectGzip: options.rejectGzip,
    pathPrefix: targetPrefix,
    symlinkMessage: (rel) => `Refusing to export symlink '${rel}' inside plugin directory`,
    escapeMessage: (rel) => `Plugin file '${rel}' escapes plugin root directory`,
  })
  const collected: Record<string, string> = {}
  for (const item of files) {
    const safeOutRel = assertSafeSkillRelativePath(`${targetPrefix}/${item.rel}`)
    collected[safeOutRel] = decodeUtf8OrThrow(readFileSync(item.abs), safeOutRel)
  }
  return collected
}

// ---------------------------------------------------------------------------
// `kits-state.json` strict parser (`500 config_corrupt` on any structural fault)
// ---------------------------------------------------------------------------

function corruptState(detail: string): never {
  throw new HelmxError('config_corrupt', `kits-state.json is corrupt: ${detail}`, 500)
}

/** Missing local kit file (ENOENT); readers translate it into `kit_manifest_invalid` like the HTTP layer maps it to 404. */
class KitFileNotFoundError extends Error {
  constructor(path: string) {
    super(`file not found: ${path}`)
    this.name = 'FileNotFoundError'
  }
}

function isNotFound(err: unknown): boolean {
  return (
    err instanceof KitFileNotFoundError ||
    (err instanceof HelmxError && err.code === 'not_found')
  )
}

const SYNCED_PROFILE_RECORD_SCHEMA = s.object(
  {
    baseDigest: s.string({ minLength: 1 }),
    base: s.object({ id: s.string(), system: s.string() }, { additionalProperties: true }),
    baseModelPreset: s.optional(s.anyObject({ additionalProperties: true })),
  },
  { additionalProperties: true },
)

const SYNCED_TEMPLATE_RECORD_SCHEMA = s.object(
  {
    baseDigest: s.string({ minLength: 1 }),
    base: s.object({ id: s.string(), label: s.string(), prompt: s.string() }, { additionalProperties: true }),
    baseModelPreset: s.optional(s.anyObject({ additionalProperties: true })),
  },
  { additionalProperties: true },
)

const SYNCED_PLUGIN_RECORD_SCHEMA = s.object(
  {
    approvedSourceKey: s.string({ minLength: 1 }),
    embeddedDigest: s.optional(s.string()),
  },
  { additionalProperties: true },
)

const KITS_STATE_FILE_SCHEMA = s.object(
  {
    schemaVersion: s.literal(SKILL_KIT_SCHEMA_VERSION),
    kits: s.record(
      s.object(
        {
          skillId: s.string(),
          syncedAt: s.number(),
          profiles: s.record(SYNCED_PROFILE_RECORD_SCHEMA),
          templates: s.record(SYNCED_TEMPLATE_RECORD_SCHEMA),
          plugins: s.record(SYNCED_PLUGIN_RECORD_SCHEMA),
        },
        { additionalProperties: true },
      ),
    ),
  },
  { additionalProperties: true },
)

const SKILL_KIT_MANIFEST_SCHEMA = s.object({
  schemaVersion: s.literal(SKILL_KIT_SCHEMA_VERSION),
  version: s.optional(s.string({ minLength: 1 })),
  plugins: s.optional(
    s.array(
      s.object({
        id: s.string(),
        source: s.optional(s.string()),
        path: s.optional(s.string()),
      }),
    ),
  ),
  profiles: s.optional(
    s.array(
      s.object({
        id: s.string(),
        path: s.string(),
      }),
    ),
  ),
  templates: s.optional(s.string()),
})

const UPSTREAM_PROFILE_BUNDLE_SCHEMA = s.object(
  {
    modelHint: s.optional(s.string()),
  },
  { additionalProperties: true },
)

const UPSTREAM_TEMPLATES_BUNDLE_SCHEMA = s.object({
  templates: s.array(
    s.object({ modelHint: s.optional(s.string()) }, { additionalProperties: true }),
    { maxItems: GLOBAL_TEMPLATES_MAX_ITEMS },
  ),
})

const kitsStateValidator = compileValidator<KitsStateFile>(KITS_STATE_FILE_SCHEMA)
const kitManifestValidator = compileValidator(SKILL_KIT_MANIFEST_SCHEMA)
const upstreamProfileValidator = compileValidator(UPSTREAM_PROFILE_BUNDLE_SCHEMA)
const upstreamTemplatesValidator = compileValidator(UPSTREAM_TEMPLATES_BUNDLE_SCHEMA)

function parseKitsStateFile(raw: unknown): KitsStateFile {
  if (raw === undefined) return { schemaVersion: SKILL_KIT_SCHEMA_VERSION, kits: {} }
  if (!kitsStateValidator.check(raw)) {
    corruptState(formatValidationIssues(kitsStateValidator.errors(raw)))
  }
  const kits: Record<string, SyncedKitState> = {}
  for (const [skillId, rawKit] of Object.entries(raw.kits)) {
    if (rawKit.skillId !== skillId) {
      corruptState(`kits['${skillId}'].skillId mismatch (got ${String(rawKit.skillId)})`)
    }
    if (!Number.isFinite(rawKit.syncedAt)) {
      corruptState(`kits['${skillId}'].syncedAt must be a finite number`)
    }
    const profiles: Record<string, SyncedKitProfileRecord> = {}
    for (const [profileId, rec] of Object.entries(rawKit.profiles)) {
      if (rec.base.id !== profileId) {
        corruptState(`kits['${skillId}'].profiles['${profileId}'].base has invalid snapshot shape`)
      }
      profiles[profileId] = {
        baseDigest: rec.baseDigest,
        base: rec.base,
        ...(rec.baseModelPreset !== undefined ? { baseModelPreset: rec.baseModelPreset } : {}),
      }
    }
    const templates: Record<string, SyncedKitTemplateRecord> = {}
    for (const [templateId, rec] of Object.entries(rawKit.templates)) {
      if (rec.base.id !== templateId) {
        corruptState(`kits['${skillId}'].templates['${templateId}'].base has invalid snapshot shape`)
      }
      templates[templateId] = {
        baseDigest: rec.baseDigest,
        base: rec.base,
        ...(rec.baseModelPreset !== undefined ? { baseModelPreset: rec.baseModelPreset } : {}),
      }
    }
    const plugins: Record<string, SyncedKitPluginRecord> = {}
    for (const [pluginId, rec] of Object.entries(rawKit.plugins)) {
      plugins[pluginId] = {
        approvedSourceKey: rec.approvedSourceKey,
        ...(rec.embeddedDigest !== undefined ? { embeddedDigest: rec.embeddedDigest } : {}),
      }
    }
    kits[skillId] = { skillId, syncedAt: rawKit.syncedAt, profiles, templates, plugins }
  }
  return { schemaVersion: SKILL_KIT_SCHEMA_VERSION, kits }
}

// ---------------------------------------------------------------------------
// Loaded upstream kit representation
// ---------------------------------------------------------------------------

interface LoadedUpstreamProfile {
  readonly id: string
  readonly path: string
  readonly snapshot: PortableProfileSnapshot
  readonly digest: string
  readonly modelPreset?: PortableProfileModelPreset
  readonly modelHint?: string
}

interface LoadedUpstreamTemplate {
  readonly id: string
  readonly snapshot: PortableTemplateSnapshot
  readonly digest: string
  readonly modelPreset?: PortableTemplateModelPreset
  readonly modelHint?: string
}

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

function parseKitJsonText(rawText: string, label: string, details: Record<string, unknown>): unknown {
  try {
    return JSON.parse(rawText)
  } catch (err) {
    throw new HelmxError(
      'kit_manifest_invalid',
      `invalid JSON in ${label}: ${err instanceof Error ? err.message : String(err)}`,
      400,
      details,
    )
  }
}

function resolveUpstreamPresetAndHint<P extends PortableProfileModelPreset>(input: {
  skillId: string
  kind: 'profile' | 'template'
  assetId: string
  model?: string
  thinkingLevel?: string
  modelScope?: PortableTemplateModelPreset['modelScope']
  initialHint?: string
}): { readonly preset: P; readonly modelHint?: string } {
  const preset: Record<string, unknown> = {}
  let modelHint = input.initialHint
  if (input.model !== undefined && input.model !== '') {
    const tierId = parseModelTierRef(input.model)
    if (tierId !== undefined) {
      if (!isValidModelTierId(tierId)) {
        throw new HelmxError(
          'kit_manifest_invalid',
          `companion ${input.kind} '${input.assetId}' has invalid tier model reference '${input.model}'`,
          400,
          { skillId: input.skillId, [`${input.kind}Id`]: input.assetId, model: input.model },
        )
      }
      preset['model'] = input.model
    } else if (modelHint === undefined) {
      // Concrete provider/model references are host-specific (L2); downgrade to read-only hint rather than auto-syncing.
      modelHint = input.model
    }
  }
  if (input.thinkingLevel !== undefined && input.thinkingLevel !== '') {
    preset['thinkingLevel'] = input.thinkingLevel
  }
  if (input.modelScope !== undefined && (preset['model'] !== undefined || preset['thinkingLevel'] !== undefined)) {
    preset['modelScope'] = input.modelScope
  }
  return { preset: preset as P, ...(modelHint !== undefined ? { modelHint } : {}) }
}

function parseKitManifestJson(rawText: string, skillId: string): SkillKitManifest {
  const parsed = parseKitJsonText(rawText, `${SKILL_KIT_MANIFEST_PATH} of skill '${skillId}'`, { skillId })
  if (!kitManifestValidator.check(parsed)) {
    throw new HelmxError(
      'kit_manifest_invalid',
      `${SKILL_KIT_MANIFEST_PATH} validation failed: ${formatValidationIssues(kitManifestValidator.errors(parsed))}`,
      400,
      { skillId },
    )
  }

  let version: string | undefined
  if (parsed.version !== undefined) {
    version = parsed.version.trim()
    if (version === '') {
      throw new HelmxError('kit_manifest_invalid', `${SKILL_KIT_MANIFEST_PATH} version must be a non-empty string`, 400, {
        skillId,
      })
    }
  }

  let plugins: SkillKitPluginEntry[] | undefined
  if (parsed.plugins !== undefined) {
    const seenPlugins = new Set<string>()
    plugins = []
    for (let i = 0; i < parsed.plugins.length; i++) {
      const item = parsed.plugins[i]!
      if (!isValidExternalPluginId(item.id)) {
        throw new HelmxError(
          'kit_manifest_invalid',
          `plugins[${i}].id '${item.id}' is invalid (must be an external plugin ID; builtin:/core: forbidden)`,
          400,
          { skillId, index: i, pluginId: item.id },
        )
      }
      if (seenPlugins.has(item.id)) {
        throw new HelmxError(
          'kit_duplicate_asset_id',
          `${SKILL_KIT_MANIFEST_PATH} declares duplicate plugin id '${item.id}'`,
          400,
          { skillId, kind: 'plugin', id: item.id },
        )
      }
      seenPlugins.add(item.id)
      const hasSource = item.source !== undefined
      const hasPath = item.path !== undefined
      if (hasSource === hasPath) {
        throw new HelmxError(
          'kit_manifest_invalid',
          `plugins[${i}] ('${item.id}') must declare exactly one of 'source' or 'path'`,
          400,
          { skillId, pluginId: item.id },
        )
      }
      plugins.push(
        hasSource
          ? { id: item.id, source: assertRemotePluginSource(item.source, 'kit_manifest_invalid') }
          : { id: item.id, path: assertSafeKitRelativePath(item.path, `plugins[${i}].path`) },
      )
    }
  }

  let profiles: SkillKitProfileEntry[] | undefined
  if (parsed.profiles !== undefined) {
    const seenProfiles = new Set<string>()
    profiles = []
    for (let i = 0; i < parsed.profiles.length; i++) {
      const item = parsed.profiles[i]!
      if (!isValidProfileId(item.id)) {
        throw new HelmxError('kit_manifest_invalid', `profiles[${i}].id '${item.id}' is not a valid profile ID`, 400, {
          skillId,
          index: i,
          profileId: item.id,
        })
      }
      if (item.id === DEFAULT_PROFILE_ID) {
        throw new HelmxError(
          'kit_manifest_invalid',
          `companion kit cannot target reserved default profile '${DEFAULT_PROFILE_ID}'`,
          400,
          { skillId, profileId: item.id },
        )
      }
      if (seenProfiles.has(item.id)) {
        throw new HelmxError(
          'kit_duplicate_asset_id',
          `${SKILL_KIT_MANIFEST_PATH} declares duplicate profile id '${item.id}'`,
          400,
          { skillId, kind: 'profile', id: item.id },
        )
      }
      seenProfiles.add(item.id)
      profiles.push({ id: item.id, path: assertSafeKitRelativePath(item.path, `profiles[${i}].path`) })
    }
  }

  const templates =
    parsed.templates !== undefined ? assertSafeKitRelativePath(parsed.templates, 'templates') : undefined

  return {
    schemaVersion: SKILL_KIT_SCHEMA_VERSION,
    ...(version !== undefined ? { version } : {}),
    ...(plugins !== undefined ? { plugins } : {}),
    ...(profiles !== undefined ? { profiles } : {}),
    ...(templates !== undefined ? { templates } : {}),
  }
}

function parseUpstreamProfileBundle(
  skillId: string,
  entry: SkillKitProfileEntry,
  profileJsonText: string,
  systemMdText: string,
): LoadedUpstreamProfile {
  const path = `${entry.path}/profile.json`
  const raw = parseKitJsonText(profileJsonText, `'${path}'`, { skillId, profileId: entry.id, path })
  if (!upstreamProfileValidator.check(raw)) {
    throw new HelmxError(
      'kit_manifest_invalid',
      `'${path}' validation failed: ${formatValidationIssues(upstreamProfileValidator.errors(raw))}`,
      400,
      { skillId, profileId: entry.id },
    )
  }
  const obj = raw as Record<string, unknown>
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_PROFILE_FIELD_SET.has(key)) {
      throw new HelmxError(
        'kit_manifest_invalid',
        `companion profile '${entry.id}' cannot declare forbidden field '${key}' in profile.json`,
        400,
        { skillId, profileId: entry.id, field: key },
      )
    }
  }
  if (Object.hasOwn(obj, 'id') && obj['id'] !== entry.id) {
    throw new HelmxError(
      'kit_manifest_invalid',
      `companion profile '${entry.id}' profile.json.id ('${String(obj['id'])}') does not match kit.json entry id`,
      400,
      { skillId, profileId: entry.id },
    )
  }

  const cleaned: Record<string, unknown> = { ...obj, id: entry.id }
  const initialHint = raw.modelHint !== undefined && raw.modelHint.trim() !== '' ? raw.modelHint.trim() : undefined
  delete cleaned['modelHint']

  let validated: Profile
  try {
    validated = validateProfileInput(cleaned)
  } catch (err) {
    throw new HelmxError(
      'kit_manifest_invalid',
      `companion profile '${entry.id}' validation failed: ${err instanceof Error ? err.message : String(err)}`,
      400,
      { skillId, profileId: entry.id },
    )
  }

  const { preset, modelHint } = resolveUpstreamPresetAndHint<PortableProfileModelPreset>({
    skillId,
    kind: 'profile',
    assetId: entry.id,
    model: validated.model,
    thinkingLevel: validated.thinkingLevel,
    initialHint,
  })
  const snapshot = toPortableProfileSnapshot(validated, systemMdText)
  return {
    id: entry.id,
    path: entry.path,
    snapshot,
    digest: computeKitDigest(snapshot),
    ...(Object.keys(preset).length > 0 ? { modelPreset: preset } : {}),
    ...(modelHint !== undefined ? { modelHint } : {}),
  }
}

function parseUpstreamTemplatesBundle(
  skillId: string,
  templatesPath: string,
  templatesJsonText: string,
): LoadedUpstreamTemplate[] {
  const raw = parseKitJsonText(templatesJsonText, `'${templatesPath}'`, { skillId, path: templatesPath })
  if (!upstreamTemplatesValidator.check(raw)) {
    throw new HelmxError(
      'kit_manifest_invalid',
      `'${templatesPath}' validation failed: ${formatValidationIssues(upstreamTemplatesValidator.errors(raw))}`,
      400,
      { skillId, path: templatesPath },
    )
  }

  const seenIds = new Set<string>()
  const out: LoadedUpstreamTemplate[] = []
  for (let i = 0; i < raw.templates.length; i++) {
    const item = raw.templates[i]!
    const cleaned: Record<string, unknown> = { ...(item as Record<string, unknown>) }
    const initialHint = item.modelHint !== undefined && item.modelHint.trim() !== '' ? item.modelHint.trim() : undefined
    delete cleaned['modelHint']

    const validated = validatePromptTemplate(cleaned, {
      fail: (msg) => {
        throw new HelmxError('kit_manifest_invalid', `'${templatesPath}' templates[${i}]: ${msg}`, 400, {
          skillId,
          path: templatesPath,
          index: i,
        })
      },
    })
    if (seenIds.has(validated.id)) {
      throw new HelmxError(
        'kit_duplicate_asset_id',
        `'${templatesPath}' declares duplicate template id '${validated.id}'`,
        400,
        { skillId, kind: 'template', id: validated.id },
      )
    }
    seenIds.add(validated.id)

    const { preset, modelHint } = resolveUpstreamPresetAndHint<PortableTemplateModelPreset>({
      skillId,
      kind: 'template',
      assetId: validated.id,
      model: validated.model,
      thinkingLevel: validated.thinkingLevel,
      modelScope: validated.modelScope,
      initialHint,
    })
    const snapshot = toPortableTemplateSnapshot(validated)
    out.push({
      id: validated.id,
      snapshot,
      digest: computeKitDigest(snapshot),
      ...(Object.keys(preset).length > 0 ? { modelPreset: preset } : {}),
      ...(modelHint !== undefined ? { modelHint } : {}),
    })
  }
  return out
}

// ---------------------------------------------------------------------------
// Two-tier secret scanner for `exportKit`
// ---------------------------------------------------------------------------

function scanSuspectedSecrets(files: Readonly<Record<string, string>>): SuspectedSecretFinding[] {
  const findings: SuspectedSecretFinding[] = []
  for (const relPath of Object.keys(files).sort(compareCodeUnit)) {
    const content = files[relPath]!
    const lines = content.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!
      for (const rule of SUSPECTED_SECRET_PATTERNS) {
        if (rule.regex.test(line)) {
          findings.push({ path: relPath, line: i + 1, kind: rule.kind })
          break
        }
      }
    }
  }
  return findings
}

function buildStarterSkillMd(
  skillId: string,
  options: {
    name?: string
    description?: string
    profileIds: readonly string[]
    templateIds: readonly string[]
    plugins: readonly SkillKitPluginEntry[]
    includedSkillIds: readonly string[]
  },
): string {
  const title = options.name?.trim() || skillId
  const desc =
    options.description?.trim() ||
    `Companion Helmx skill kit for ${title} (install or sync bundled profiles, prompt templates, and plugin dependencies via /skill:${skillId}).`
  const yamlQuote = (v: string): string => JSON.stringify(v)
  const lines: string[] = [
    '---',
    `name: ${yamlQuote(title)}`,
    `description: ${yamlQuote(desc)}`,
    '---',
    '',
    `# ${title}`,
    '',
    'This skill ships a Helmx companion kit (`helmx/kit.json`). Load `skill-kits` to synchronize or update its assets cleanly without overwriting local paths, concrete models, or `MEMORY.md`.',
    '',
  ]
  if (options.profileIds.length > 0) {
    lines.push('## Companion Profiles', '')
    for (const id of options.profileIds) {
      lines.push(`- \`${id}\` (\`helmx/profiles/${id}/\`)`)
    }
    lines.push('')
  }
  if (options.templateIds.length > 0) {
    lines.push('## Global Prompt Templates', '')
    for (const id of options.templateIds) {
      lines.push(`- \`${id}\` (\`helmx/templates/templates.json\`)`)
    }
    lines.push('')
  }
  if (options.plugins.length > 0) {
    lines.push('## Plugin Dependencies', '')
    for (const plugin of options.plugins) {
      if (plugin.source !== undefined) {
        lines.push(`- \`${plugin.id}\` (remote source: \`${plugin.source}\`)`)
      } else {
        lines.push(`- \`${plugin.id}\` (bundled at \`${plugin.path}/\`)`)
      }
    }
    lines.push('')
  }
  if (options.includedSkillIds.length > 0) {
    lines.push('## Referenced Custom Skills', '')
    for (const refId of options.includedSkillIds) {
      lines.push(`- \`${refId}\` (\`references/included-skills/${refId}/SKILL.md\`)`)
    }
    lines.push('')
  }
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// KitSyncEngine
// ---------------------------------------------------------------------------

/**
 * Companion Skill Kit policy: manifest parsing, `<dataDir>/kits-state.json` baseline ledger (file lock +
 * atomic JSON write through the host), five-state reconciliation, and sanitized three-mode export with the
 * two-tier secret gate. Every kernel-owned fact comes in through `KitSyncEngineDeps`; no fallback.
 */
export class KitSyncEngine {
  constructor(private readonly deps: KitSyncEngineDeps) {}

  /** Ledger path resolved per call so lifecycle guards and late host wiring stay effective. */
  private get statePath(): string {
    return this.deps.kitSync.getKitsStatePath()
  }

  /** Read the raw ledger JSON; a missing file yields the empty ledger, any other failure is explicit. */
  private async readStateJson(path: string): Promise<unknown> {
    let text: string
    try {
      text = await readFile(path, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw err
    }
    try {
      return JSON.parse(text)
    } catch (err) {
      corruptState(`failed to parse JSON in ${path}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  private async readStateUnlocked(): Promise<KitsStateFile> {
    return parseKitsStateFile(await this.readStateJson(this.statePath))
  }

  /** Current baseline ledger under the ledger file lock (callers must not hold the same lock). */
  async readState(): Promise<KitsStateFile> {
    return this.deps.withFileLock(this.statePath, () => this.readStateUnlocked())
  }

  /** Atomic ledger write with the exact `kits-state.json` byte format (2-space JSON + trailing newline, 0600). */
  private async writeState(stateFile: KitsStateFile): Promise<void> {
    await this.deps.atomicWriteFile(this.statePath, `${JSON.stringify(stateFile, null, 2)}\n`)
  }

  private resolveLocalSkillDir(skill: SkillSummary, scope: KitSyncScope): string | undefined {
    return this.deps.kitSync.resolveLocalSkillDir(skill, scope)
  }

  /** Detect whether a discovered skill contains `helmx/kit.json` (or a symlink attempting to spoof `helmx` / `helmx/kit.json`). */
  private hasKitCandidate(skill: SkillSummary, localSkillDir: string | undefined): boolean {
    if (skill.references.includes(SKILL_KIT_MANIFEST_PATH)) return true
    if (localSkillDir === undefined) return false
    try {
      const helmxStat = lstatSync(join(localSkillDir, 'helmx'))
      if (helmxStat.isSymbolicLink()) return true
      if (!helmxStat.isDirectory()) return false
      lstatSync(join(localSkillDir, SKILL_KIT_MANIFEST_PATH))
      return true
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false
      return true
    }
  }

  /** Visible skills for the scope (Hub catalog, or the merged node / workspace catalog; the port reports 501 when unwired). */
  private async discoverSkills(scope: KitSyncScope): Promise<SkillSummary[]> {
    if (scope.cwd !== undefined && scope.nodeId === undefined) {
      throw new HelmxError('validation_error', 'cwd requires an explicit nodeId', 400, { cwd: scope.cwd })
    }
    return this.deps.kitSync.listSkills(scope)
  }

  private async loadKitBundle(skill: SkillSummary, scope: KitSyncScope): Promise<LoadedKitBundle> {
    const localSkillDir = this.resolveLocalSkillDir(skill, scope)
    const readFile = async (relPath: string): Promise<string> => {
      try {
        if (localSkillDir !== undefined) return readLocalFileInsideSkill(localSkillDir, relPath, skill.id)
        if (scope.nodeId === undefined) {
          throw new HelmxError('unsupported', 'scoped skill reader is not available for remote kit', 501)
        }
        return await this.deps.kitSync.readRemoteSkillFile(skill.id, relPath, scope)
      } catch (err) {
        if (isNotFound(err)) {
          throw new HelmxError(
            'kit_manifest_invalid',
            `companion kit file '${relPath}' not found in skill '${skill.id}'`,
            400,
            { skillId: skill.id, path: relPath },
          )
        }
        throw err
      }
    }

    const manifestText = await readFile(SKILL_KIT_MANIFEST_PATH)
    const manifest = parseKitManifestJson(manifestText, skill.id)

    const loadedProfiles: LoadedUpstreamProfile[] = []
    for (const entry of manifest.profiles ?? []) {
      if (localSkillDir !== undefined) {
        assertLocalDirInsideSkill(localSkillDir, entry.path, skill.id)
      }
      const profileJsonText = await readFile(`${entry.path}/profile.json`)
      const systemMdText = await readFile(`${entry.path}/SYSTEM.md`)
      loadedProfiles.push(parseUpstreamProfileBundle(skill.id, entry, profileJsonText, systemMdText))
    }

    let loadedTemplates: LoadedUpstreamTemplate[] = []
    if (manifest.templates !== undefined) {
      const templatesJsonText = await readFile(manifest.templates)
      loadedTemplates = parseUpstreamTemplatesBundle(skill.id, manifest.templates, templatesJsonText)
    }

    const loadedPlugins: LoadedUpstreamPlugin[] = []
    for (const entry of manifest.plugins ?? []) {
      if (entry.source !== undefined) {
        loadedPlugins.push({
          id: entry.id,
          source: entry.source,
          sourceKey: `source:${entry.source}`,
        })
      } else {
        const relPath = entry.path
        if (localSkillDir !== undefined) {
          const pluginDirReal = assertLocalDirInsideSkill(localSkillDir, relPath, skill.id)
          const embeddedDigest = hashAndVerifyEmbeddedPluginDir(pluginDirReal, skill.id, relPath)
          loadedPlugins.push({
            id: entry.id,
            path: relPath,
            resolvedPath: pluginDirReal,
            sourceKey: `path:${relPath}`,
            embeddedDigest,
          })
        } else {
          loadedPlugins.push({
            id: entry.id,
            path: relPath,
            sourceKey: `path:${relPath}`,
            remotePathUnsupported: true,
          })
        }
      }
    }

    return {
      skillId: skill.id,
      ...(skill.source !== undefined ? { skillSource: skill.source } : {}),
      manifest,
      profiles: loadedProfiles,
      templates: loadedTemplates,
      plugins: loadedPlugins,
    }
  }

  private resolveMissingTier(modelRef: string | undefined, tiers: Readonly<Record<string, ModelTierSpec>>): string | undefined {
    if (modelRef === undefined) return undefined
    const tierId = parseModelTierRef(modelRef)
    if (tierId === undefined) return undefined
    const spec = tiers[tierId]
    if (spec === undefined) return tierId
    const slash = spec.model.indexOf('/')
    if (slash > 0 && slash < spec.model.length - 1) {
      if (this.deps.kitSync.isModelDisabled(spec.model.slice(0, slash), spec.model.slice(slash + 1))) {
        return tierId
      }
    }
    return undefined
  }

  /** Scan visible skills containing `helmx/kit.json` and return deterministic reconciliation diffs. */
  async listStatus(scope: KitSyncScope = {}): Promise<SkillKitsStatusResponse> {
    const visibleSkills = await this.discoverSkills(scope)
    const stateFile = await this.readState()

    const profileOwnerById = new Map<string, string>()
    const templateOwnerById = new Map<string, string>()
    for (const [ownerSkillId, kitState] of Object.entries(stateFile.kits)) {
      for (const profileId of Object.keys(kitState.profiles)) {
        if (!profileOwnerById.has(profileId)) profileOwnerById.set(profileId, ownerSkillId)
      }
      for (const templateId of Object.keys(kitState.templates)) {
        if (!templateOwnerById.has(templateId)) templateOwnerById.set(templateId, ownerSkillId)
      }
    }

    const localProfiles = await this.deps.profiles.list()
    const localProfileById = new Map(localProfiles.map((p) => [p.id, p]))
    const localTemplates = await this.deps.kitSync.listTemplates()
    const localTemplateById = new Map(localTemplates.map((t) => [t.id, t]))
    const installedPluginsById = new Map(this.deps.listPlugins().map((p) => [p.id, p]))
    const registeredTiers = this.deps.kitSync.getRegisteredTiers()

    const kits: SkillKitStatusSummary[] = []

    for (const skill of visibleSkills) {
      const localSkillDir = this.resolveLocalSkillDir(skill, scope)
      if (!this.hasKitCandidate(skill, localSkillDir)) continue

      let bundle: LoadedKitBundle
      try {
        bundle = await this.loadKitBundle(skill, scope)
      } catch (err) {
        const message = this.deps.redact(err instanceof Error ? err.message : String(err))
        kits.push({
          skillId: skill.id,
          ...(skill.source !== undefined ? { source: skill.source } : {}),
          status: 'invalid_manifest',
          error: message,
          ...(err instanceof HelmxError ? { errorCode: err.code } : {}),
          profiles: [],
          templates: [],
          plugins: [],
        })
        continue
      }

      const prevKitState = stateFile.kits[skill.id]

      // ---- Reconcile profiles & global prompt templates ----
      const reconcileAsset = <
        TSnapshot,
        TPreset extends PortableProfileModelPreset | PortableTemplateModelPreset,
      >(input: {
        id: string
        upstreamSnapshot: TSnapshot
        upstreamDigest: string
        upstreamPreset?: TPreset
        modelHint?: string
        otherOwner?: string
        baseRec?: { baseDigest: string; base: TSnapshot; baseModelPreset?: TPreset }
        localPresent: boolean
        localSnapshot?: TSnapshot
        localDigest?: string
        localModelPreset?: TPreset
        managedByPlugin?: string
      }) => {
        const missingTier = this.resolveMissingTier(input.upstreamPreset?.model, registeredTiers)
        if (input.otherOwner !== undefined && input.otherOwner !== skill.id) {
          return {
            id: input.id,
            status: 'owned_by_other_kit' as const,
            ownerSkillId: input.otherOwner,
            upstream: input.upstreamSnapshot,
            ...(input.upstreamPreset !== undefined ? { upstreamModelPreset: input.upstreamPreset } : {}),
            ...(input.modelHint !== undefined ? { modelHint: input.modelHint } : {}),
            ...(missingTier !== undefined ? { missingTier } : {}),
          }
        }
        const { status, modelPresetSyncable } = deriveKitAssetStatus({
          baseRec: input.baseRec,
          localPresent: input.localPresent,
          localDigest: input.localDigest,
          upstreamDigest: input.upstreamDigest,
          upstreamPreset: input.upstreamPreset,
          localPreset: input.localModelPreset,
          missingTier,
        })
        return {
          id: input.id,
          status,
          ...(input.managedByPlugin !== undefined ? { managedByPlugin: input.managedByPlugin } : {}),
          upstream: input.upstreamSnapshot,
          ...(status === 'conflict' && input.baseRec !== undefined ? { base: input.baseRec.base } : {}),
          ...(input.localSnapshot !== undefined &&
          (status === 'conflict' || status === 'unmanaged_collision' || status === 'local_ahead')
            ? { local: input.localSnapshot }
            : {}),
          ...(input.upstreamPreset !== undefined ? { upstreamModelPreset: input.upstreamPreset } : {}),
          ...(input.baseRec?.baseModelPreset !== undefined ? { baseModelPreset: input.baseRec.baseModelPreset } : {}),
          ...(input.localModelPreset !== undefined ? { localModelPreset: input.localModelPreset } : {}),
          ...(modelPresetSyncable ? { modelPresetSyncable: true } : {}),
          ...(input.modelHint !== undefined ? { modelHint: input.modelHint } : {}),
          ...(missingTier !== undefined ? { missingTier } : {}),
        }
      }

      const profileItems: SkillKitProfileStatusItem[] = []
      for (const upstream of bundle.profiles) {
        const localProfile = localProfileById.get(upstream.id)
        let localSnapshot: PortableProfileSnapshot | undefined
        let localDigest: string | undefined
        let localModelPreset: PortableProfileModelPreset | undefined
        if (localProfile !== undefined) {
          let localSystem = ''
          try {
            localSystem = await this.deps.profiles.getSystem(localProfile.id)
          } catch (err) {
            if (!isNotFound(err)) throw err
          }
          localSnapshot = toPortableProfileSnapshot(localProfile, localSystem)
          localDigest = computeKitDigest(localSnapshot)
          localModelPreset = extractLocalProfileModelPreset(localProfile)
        }
        profileItems.push(
          reconcileAsset({
            id: upstream.id,
            upstreamSnapshot: upstream.snapshot,
            upstreamDigest: upstream.digest,
            upstreamPreset: upstream.modelPreset,
            modelHint: upstream.modelHint,
            otherOwner: profileOwnerById.get(upstream.id),
            baseRec: prevKitState?.profiles[upstream.id],
            localPresent: localProfile !== undefined,
            localSnapshot,
            localDigest,
            localModelPreset,
            managedByPlugin: localProfile?.managedByPlugin,
          }),
        )
      }

      const templateItems: SkillKitTemplateStatusItem[] = bundle.templates.map((upstream) => {
        const localTemplate = localTemplateById.get(upstream.id)
        const localSnapshot = localTemplate !== undefined ? toPortableTemplateSnapshot(localTemplate) : undefined
        return reconcileAsset({
          id: upstream.id,
          upstreamSnapshot: upstream.snapshot,
          upstreamDigest: upstream.digest,
          upstreamPreset: upstream.modelPreset,
          modelHint: upstream.modelHint,
          otherOwner: templateOwnerById.get(upstream.id),
          baseRec: prevKitState?.templates[upstream.id],
          localPresent: localTemplate !== undefined,
          localSnapshot,
          localDigest: localSnapshot !== undefined ? computeKitDigest(localSnapshot) : undefined,
          localModelPreset: localTemplate !== undefined ? extractLocalTemplateModelPreset(localTemplate) : undefined,
        })
      })

      // ---- Reconcile plugins ----
      const pluginItems: SkillKitPluginStatusItem[] = []
      for (const upstream of bundle.plugins) {
        if (upstream.remotePathUnsupported) {
          pluginItems.push({
            id: upstream.id,
            status: 'remote_plugin_path_unsupported',
            path: upstream.path,
            sourceKey: upstream.sourceKey,
            diagnostic: `Skill '${skill.id}' is on remote node '${scope.nodeId ?? 'remote'}' and declares embedded plugin path '${upstream.path}', which cannot be installed directly onto the Hub host; sync the skill on the Hub machine or switch to a remote npm:/git: source.`,
          })
          continue
        }

        const installed = installedPluginsById.get(upstream.id)
        const managedRecord = this.deps.kitSync.getManagedPluginRecord(upstream.id)
        const prevPlugin = prevKitState?.plugins[upstream.id]

        let status: SkillKitPluginStatus
        let contentChanged = false

        if (installed === undefined) {
          status = 'missing'
        } else if (prevPlugin !== undefined) {
          if (prevPlugin.approvedSourceKey !== upstream.sourceKey) {
            status = 'source_changed'
          } else {
            status = 'installed'
            if (
              upstream.embeddedDigest !== undefined &&
              prevPlugin.embeddedDigest !== undefined &&
              prevPlugin.embeddedDigest !== upstream.embeddedDigest
            ) {
              contentChanged = true
            }
          }
        } else {
          const managedSource = managedRecord?.source ?? installed.managed?.source
          if (managedSource !== undefined) {
            if (upstream.source !== undefined) {
              status =
                managedSource.kind === 'local' || managedSource.raw !== upstream.source
                  ? 'source_changed'
                  : 'installed'
            } else {
              const installedPathReal =
                managedSource.kind === 'local' ? safeRealpathOrUndefined(managedSource.path) : undefined
              status =
                managedSource.kind !== 'local' ||
                (upstream.resolvedPath !== undefined &&
                  installedPathReal !== undefined &&
                  installedPathReal !== upstream.resolvedPath)
                  ? 'source_changed'
                  : 'installed'
            }
          } else {
            status = 'installed'
          }
        }

        pluginItems.push({
          id: upstream.id,
          status,
          ...(upstream.source !== undefined ? { source: upstream.source } : {}),
          ...(upstream.path !== undefined ? { path: upstream.path } : {}),
          ...(upstream.resolvedPath !== undefined ? { resolvedPath: upstream.resolvedPath } : {}),
          sourceKey: upstream.sourceKey,
          ...(prevPlugin !== undefined ? { approvedSourceKey: prevPlugin.approvedSourceKey } : {}),
          ...(installed?.version !== undefined ? { installedVersion: installed.version } : {}),
          ...(installed !== undefined ? { enabled: installed.enabled } : {}),
          ...(contentChanged ? { contentChanged: true } : {}),
        })
      }

      // ---- Aggregate top-level kit status ----
      const status = aggregateKitStatus(prevKitState !== undefined, profileItems, templateItems, pluginItems)
      kits.push({
        skillId: skill.id,
        ...(skill.source !== undefined ? { source: skill.source } : {}),
        ...(bundle.manifest.version !== undefined ? { version: bundle.manifest.version } : {}),
        status,
        ...(prevKitState !== undefined ? { syncedAt: prevKitState.syncedAt } : {}),
        profiles: profileItems,
        templates: templateItems,
        plugins: pluginItems,
      })
    }

    kits.sort((a, b) => compareCodeUnit(a.skillId, b.skillId))
    return { kits }
  }

  /** Verify disk state and advance (or remove) baseline records for a companion kit in `kits-state.json`. */
  async recordKit(input: SkillKitRecordInput): Promise<SkillKitRecordResult> {
    this.deps.kitSync.assertWritable()
    try {
      assertSkillId(input.id)
    } catch (err) {
      throw new HelmxError(
        'validation_error',
        err instanceof Error ? err.message : `illegal skill id: ${String(input.id)}`,
        400,
        { skillId: input.id },
      )
    }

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

    const scope = {
      ...(input.nodeId !== undefined ? { nodeId: input.nodeId } : {}),
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
    }
    const visibleSkills = await this.discoverSkills(scope)
    const skill = visibleSkills.find((s) => s.id === input.id)
    if (skill === undefined) {
      throw new HelmxError('not_found', `skill '${input.id}' not found`, 404, { skillId: input.id })
    }
    const localSkillDir = this.resolveLocalSkillDir(skill, scope)
    if (!this.hasKitCandidate(skill, localSkillDir)) {
      throw new HelmxError(
        'not_found',
        `skill '${input.id}' does not contain a companion kit (${SKILL_KIT_MANIFEST_PATH})`,
        404,
        { skillId: input.id },
      )
    }

    const bundle = await this.loadKitBundle(skill, scope)
    const upstreamProfileMap = new Map(bundle.profiles.map((p) => [p.id, p]))
    const upstreamTemplateMap = new Map(bundle.templates.map((t) => [t.id, t]))
    const upstreamPluginMap = new Map(bundle.plugins.map((p) => [p.id, p]))

    // Validate explicit asset filters before acquiring file lock.
    const assertDeclared = (ids: readonly string[] | undefined, map: ReadonlyMap<string, unknown>, kind: 'profile' | 'template' | 'plugin'): void => {
      for (const id of ids ?? []) {
        if (!map.has(id)) {
          throw new HelmxError(
            'validation_error',
            `${kind} '${id}' is not declared in '${input.id}' ${SKILL_KIT_MANIFEST_PATH}`,
            400,
            { skillId: input.id, [`${kind}Id`]: id },
          )
        }
      }
    }
    assertDeclared(input.profiles, upstreamProfileMap, 'profile')
    assertDeclared(input.templates, upstreamTemplateMap, 'template')
    assertDeclared(input.plugins, upstreamPluginMap, 'plugin')

    const localProfiles = await this.deps.profiles.list()
    const localProfileById = new Map(localProfiles.map((p) => [p.id, p]))
    const localTemplates = await this.deps.kitSync.listTemplates()
    const localTemplateById = new Map(localTemplates.map((t) => [t.id, t]))
    const installedPluginsById = new Map(this.deps.listPlugins().map((p) => [p.id, p]))

    const explicitProfiles = input.profiles !== undefined ? new Set(input.profiles) : undefined
    const explicitTemplates = input.templates !== undefined ? new Set(input.templates) : undefined
    const explicitPlugins = input.plugins !== undefined ? new Set(input.plugins) : undefined

    const nextState = await this.deps.withFileLock(this.statePath, async () => {
      const stateFile = await this.readStateUnlocked()
      const prevKit = stateFile.kits[input.id]

      const profileOwnerById = new Map<string, string>()
      const templateOwnerById = new Map<string, string>()
      for (const [ownerSkillId, kitState] of Object.entries(stateFile.kits)) {
        if (ownerSkillId === input.id) continue
        for (const pid of Object.keys(kitState.profiles)) profileOwnerById.set(pid, ownerSkillId)
        for (const tid of Object.keys(kitState.templates)) templateOwnerById.set(tid, ownerSkillId)
      }

      const reconcileRecordedAssets = <
        TUpstream extends { id: string; digest: string; snapshot: TSnapshot; modelPreset?: TPreset },
        TSnapshot,
        TPreset,
        TLocal,
        TRecord extends { baseDigest: string; base: TSnapshot; baseModelPreset?: TPreset },
      >(opts: {
        kind: 'profile' | 'template'
        createVerb: 'create' | 'save'
        upstreams: readonly TUpstream[]
        explicit: ReadonlySet<string> | undefined
        owners: ReadonlyMap<string, string>
        locals: ReadonlyMap<string, TLocal>
        prev: Readonly<Record<string, TRecord>> | undefined
        getManagedBy?: (local: TLocal) => string | undefined
      }): Record<string, TRecord> => {
        const out: Record<string, TRecord> = {}
        const idField = `${opts.kind}Id`
        for (const upstream of opts.upstreams) {
          const prevRec = opts.prev?.[upstream.id]
          if (opts.explicit !== undefined && !opts.explicit.has(upstream.id)) {
            if (prevRec !== undefined) out[upstream.id] = prevRec
            continue
          }
          const otherOwner = opts.owners.get(upstream.id)
          if (otherOwner !== undefined) {
            if (opts.explicit !== undefined) {
              throw new HelmxError(
                'kit_asset_owned_by_other',
                `${opts.kind} '${upstream.id}' is already owned by companion kit '${otherOwner}'`,
                409,
                { skillId: input.id, [idField]: upstream.id, ownerSkillId: otherOwner },
              )
            }
            continue
          }
          const local = opts.locals.get(upstream.id)
          if (local === undefined) {
            if (opts.explicit !== undefined) {
              throw new HelmxError(
                'kit_asset_not_installed',
                `${opts.kind} '${upstream.id}' does not exist locally yet; ${opts.createVerb} it before recording baseline`,
                409,
                { skillId: input.id, [idField]: upstream.id },
              )
            }
            // Preserve deleted_locally baseline so future updates never resurrect a user-deleted asset.
            if (prevRec !== undefined) out[upstream.id] = prevRec
            continue
          }
          const managedBy = opts.getManagedBy?.(local)
          if (managedBy !== undefined) {
            if (opts.explicit !== undefined) {
              throw new HelmxError(
                'profile_managed_by_plugin',
                `profile '${upstream.id}' is managed by '${managedBy}' and cannot be claimed by a kit`,
                403,
                { skillId: input.id, profileId: upstream.id, managedByPlugin: managedBy },
              )
            }
            continue
          }
          out[upstream.id] = {
            baseDigest: upstream.digest,
            base: upstream.snapshot,
            ...(upstream.modelPreset !== undefined ? { baseModelPreset: upstream.modelPreset } : {}),
          } as TRecord
        }
        return out
      }

      const nextProfiles = reconcileRecordedAssets<
        LoadedUpstreamProfile,
        PortableProfileSnapshot,
        PortableProfileModelPreset,
        Profile,
        SyncedKitProfileRecord
      >({
        kind: 'profile',
        createVerb: 'create',
        upstreams: bundle.profiles,
        explicit: explicitProfiles,
        owners: profileOwnerById,
        locals: localProfileById,
        prev: prevKit?.profiles,
        getManagedBy: (p) => p.managedByPlugin,
      })

      const nextTemplates = reconcileRecordedAssets<
        LoadedUpstreamTemplate,
        PortableTemplateSnapshot,
        PortableTemplateModelPreset,
        PromptTemplate,
        SyncedKitTemplateRecord
      >({
        kind: 'template',
        createVerb: 'save',
        upstreams: bundle.templates,
        explicit: explicitTemplates,
        owners: templateOwnerById,
        locals: localTemplateById,
        prev: prevKit?.templates,
      })

      const nextPlugins: Record<string, SyncedKitPluginRecord> = {}
      for (const upstream of bundle.plugins) {
        const selected = explicitPlugins === undefined || explicitPlugins.has(upstream.id)
        if (!selected) {
          if (prevKit?.plugins[upstream.id] !== undefined) {
            nextPlugins[upstream.id] = prevKit.plugins[upstream.id]!
          }
          continue
        }
        if (upstream.remotePathUnsupported) {
          if (explicitPlugins !== undefined) {
            throw new HelmxError(
              'remote_plugin_path_unsupported',
              `plugin '${upstream.id}' uses embedded path '${upstream.path}' on a remote node and cannot be recorded as installed from Hub`,
              400,
              { skillId: input.id, pluginId: upstream.id },
            )
          }
          continue
        }
        if (!installedPluginsById.has(upstream.id)) {
          if (explicitPlugins !== undefined) {
            throw new HelmxError(
              'kit_plugin_not_installed',
              `plugin '${upstream.id}' is not installed on Hub yet; install it before recording baseline`,
              409,
              { skillId: input.id, pluginId: upstream.id },
            )
          }
          continue
        }
        nextPlugins[upstream.id] = {
          approvedSourceKey: upstream.sourceKey,
          ...(upstream.embeddedDigest !== undefined ? { embeddedDigest: upstream.embeddedDigest } : {}),
        }
      }

      const updated: SyncedKitState = {
        skillId: input.id,
        syncedAt: (this.deps.now ?? Date.now)(),
        profiles: nextProfiles,
        templates: nextTemplates,
        plugins: nextPlugins,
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
    if (!isJsonObject(input)) {
      throw new HelmxError('validation_error', 'kit export input must be a JSON object', 400)
    }
    try {
      assertSkillId(input.skillId)
    } catch (err) {
      throw new HelmxError(
        'validation_error',
        err instanceof Error ? err.message : `illegal skillId: ${String(input.skillId)}`,
        400,
        { skillId: input.skillId },
      )
    }

    const files: Record<string, string> = {}
    const warnings: string[] = []

    // ---- Validate unique IDs across inputs ----
    const profileIds = assertUniqueIds(input.profiles ?? [], 'profile')
    const templateIds = assertUniqueIds(input.templates ?? [], 'template')
    const pluginInputs = assertUniquePluginInputs(input.plugins ?? [])

    const applyExportedModelFields = (
      out: Record<string, unknown>,
      src: { model?: string; thinkingLevel?: string; modelScope?: string },
      label: string,
      concretePolicy: 'downgrade' | 'strip',
    ): void => {
      if (src.model !== undefined && src.model !== '') {
        if (parseModelTierRef(src.model) !== undefined) {
          out['model'] = src.model
        } else if (concretePolicy === 'downgrade') {
          out['modelHint'] = src.model
          warnings.push(`${label}: downgraded concrete model '${src.model}' to read-only modelHint (use tier/<id> for portable presets)`)
        } else {
          warnings.push(`${label}: stripped concrete model '${src.model}' (use tier/<id> for portable presets)`)
        }
      }
      if (src.thinkingLevel !== undefined && src.thinkingLevel !== '') out['thinkingLevel'] = src.thinkingLevel
      if (src.modelScope !== undefined && (out['model'] !== undefined || out['thinkingLevel'] !== undefined)) {
        out['modelScope'] = src.modelScope
      }
    }

    // ---- Export Profiles (L1 + L1.5 sanitized; L2/L3 strictly excluded) ----
    const manifestProfiles: SkillKitProfileEntry[] = []
    const referencedSkillIds = new Set<string>()
    for (const profileId of profileIds) {
      if (!isValidProfileId(profileId)) {
        throw new HelmxError('validation_error', `illegal profile id: ${profileId}`, 400, { profileId })
      }
      if (profileId === DEFAULT_PROFILE_ID) {
        throw new HelmxError('validation_error', `default profile '${DEFAULT_PROFILE_ID}' cannot be exported into a companion kit`, 400, { profileId })
      }
      const profile = await this.deps.profiles.get(profileId)
      if (profile === undefined) {
        throw new HelmxError('not_found', `profile not found: ${profileId}`, 404, { profileId })
      }
      let system = ''
      try {
        system = await this.deps.profiles.getSystem(profileId)
      } catch (err) {
        if (!isNotFound(err)) throw err
      }

      const exportedProfile: Record<string, unknown> = { id: profile.id }
      if (profile.name !== undefined && profile.name.trim() !== '') exportedProfile['name'] = profile.name
      if (profile.tags !== undefined && profile.tags.length > 0) exportedProfile['tags'] = [...profile.tags]
      if (profile.skills !== undefined) {
        exportedProfile['skills'] = [...profile.skills]
        if (input.includeReferencedSkills === true) {
          for (const refSkillId of profile.skills) {
            if (refSkillId !== input.skillId) referencedSkillIds.add(refSkillId)
          }
        }
      }
      if (profile.restrictToCwd === true) exportedProfile['restrictToCwd'] = true
      if (profile.starters !== undefined && profile.starters.length > 0) {
        exportedProfile['starters'] = profile.starters.map((starter) => {
          const out: Record<string, unknown> = { label: starter.label.trim(), prompt: normalizeKitText(starter.prompt) }
          if (starter.pinToEmpty === false) out['pinToEmpty'] = false
          if (starter.autoSend === true) out['autoSend'] = true
          applyExportedModelFields(out, starter, `profile '${profileId}' starter '${starter.label}'`, 'strip')
          return out
        })
      }
      applyExportedModelFields(exportedProfile, profile, `profile '${profileId}'`, 'downgrade')

      const relDir = `helmx/profiles/${profileId}`
      files[`${relDir}/profile.json`] = `${JSON.stringify(exportedProfile, null, 2)}\n`
      files[`${relDir}/SYSTEM.md`] = normalizeKitText(system)
      manifestProfiles.push({ id: profileId, path: relDir })
    }

    // ---- Export Global Prompt Templates (L1 + L1.5 sanitized) ----
    let manifestTemplatesPath: string | undefined
    if (templateIds.length > 0) {
      const templateById = new Map((await this.deps.kitSync.listTemplates()).map((t) => [t.id, t]))
      const exportedTemplates: Array<Record<string, unknown>> = templateIds.map((templateId) => {
        const tpl = templateById.get(templateId)
        if (tpl === undefined) throw new HelmxError('not_found', `template not found: ${templateId}`, 404, { templateId })
        const out: Record<string, unknown> = { id: tpl.id, label: tpl.label.trim(), prompt: normalizeKitText(tpl.prompt) }
        if (tpl.autoSend === true) out['autoSend'] = true
        applyExportedModelFields(out, tpl, `template '${templateId}'`, 'downgrade')
        return out
      })
      manifestTemplatesPath = 'helmx/templates/templates.json'
      files[manifestTemplatesPath] = `${JSON.stringify({ templates: exportedTemplates }, null, 2)}\n`
    }

    // ---- Optionally bundle referenced custom skills under references/included-skills/<id>/ ----
    const includedSkillIds: string[] = []
    if (input.includeReferencedSkills === true && referencedSkillIds.size > 0) {
      const hubSkills = await this.deps.skills.list()
      const hubSkillById = new Map(hubSkills.map((s) => [s.id, s]))
      for (const refId of [...referencedSkillIds].sort(compareCodeUnit)) {
        const summary = hubSkillById.get(refId)
        if (summary === undefined) {
          warnings.push(`referenced skill '${refId}' was not found on Hub and was omitted`)
          continue
        }
        if (summary.managedByPlugin !== undefined) continue
        const skillMd = await this.deps.skills.readFile(refId, 'SKILL.md')
        files[`references/included-skills/${refId}/SKILL.md`] = normalizeKitText(skillMd)
        for (const refPath of summary.references) {
          if (refPath.startsWith('helmx/')) continue
          const refText = await this.deps.skills.readFile(refId, refPath)
          const outRel = assertSafeSkillRelativePath(`references/included-skills/${refId}/${refPath}`)
          files[outRel] = normalizeKitText(refText)
        }
        includedSkillIds.push(refId)
      }
    }

    // ---- Export Plugins (bundle / source / reference) ----
    const manifestPlugins: SkillKitPluginEntry[] = []
    const installedPluginsById = new Map(this.deps.listPlugins().map((p) => [p.id, p]))
    const stagingRootsToClean: string[] = []
    try {
      for (const pluginInput of pluginInputs) {
        const pluginId = pluginInput.id
        const managedRecord = this.deps.kitSync.getManagedPluginRecord(pluginId)
        const installedSummary = installedPluginsById.get(pluginId)

        if (pluginInput.mode === 'reference') {
          let remoteSource: string | undefined
          if (pluginInput.source !== undefined) {
            remoteSource = assertRemotePluginSource(pluginInput.source, 'validation_error')
          } else {
            const candidate = managedRecord?.source ?? installedSummary?.managed?.source
            if (candidate !== undefined && (candidate.kind === 'npm' || candidate.kind === 'git')) {
              remoteSource = assertRemotePluginSource(candidate.raw, 'validation_error')
            }
          }
          if (remoteSource === undefined) {
            throw new HelmxError(
              'plugin_missing_remote_source',
              `plugin '${pluginId}' has no remote npm:/git: source for 'reference' mode (provide an explicit remote source or choose 'bundle' / 'source' mode)`,
              400,
              { pluginId },
            )
          }
          manifestPlugins.push({ id: pluginId, source: remoteSource })
          continue
        }

        const sourceDir = await this.resolveInstalledPluginDir(pluginId, managedRecord)
        if (sourceDir === undefined) {
          throw new HelmxError(
            'plugin_source_missing',
            `installed source directory for plugin '${pluginId}' was not found under Hub installed-plugins`,
            404,
            { pluginId },
          )
        }

        const relTarget = `helmx/plugins/${pluginId}`
        if (pluginInput.mode === 'source') {
          const pluginFiles = collectExportablePluginFiles(sourceDir, relTarget, {
            excludeDirs: SOURCE_EXCLUDED_DIRS,
          })
          Object.assign(files, pluginFiles)
          manifestPlugins.push({ id: pluginId, path: relTarget })
          continue
        }

        // mode === 'bundle'
        const stagingRoot = join(this.deps.kitSync.getStagingRoot(), `kit-export-${randomUUID()}`)
        stagingRootsToClean.push(stagingRoot)
        const stagingPluginDir = join(stagingRoot, pluginId)
        await mkdir(stagingRoot, { recursive: true })

        const bundleResult = await this.deps.kitSync.buildPluginStandaloneBundle({
          pluginDir: sourceDir,
          outDir: stagingPluginDir,
          pluginId,
          emitGzip: false,
        })
        if (bundleResult === undefined) {
          throw new HelmxError(
            'unsupported_plugin_bundle',
            `Current host build provider does not implement buildPluginStandaloneBundle (cannot export plugin '${pluginId}' in bundle mode)`,
            501,
            { pluginId },
          )
        }

        // Doctor verification runs only when the host wired a plugin management port (absent -> skipped, as before).
        const doctorReport = await this.deps.kitSync.doctorPluginDir(stagingPluginDir)
        if (doctorReport !== undefined && !doctorReport.ok) {
          const first = doctorReport.checks.find((c) => c.error !== undefined)
          const reason = first?.error === undefined ? 'check failed' : `${first.label}: ${first.error.message}`
          throw new HelmxError(
            'plugin_bundle_doctor_failed',
            `Standalone bundle 4-stage doctor failed for plugin '${pluginId}' (${reason})`,
            422,
            { pluginId, report: doctorReport },
          )
        }

        if (bundleResult.sizeWarning !== undefined && bundleResult.sizeWarning.trim() !== '') {
          warnings.push(bundleResult.sizeWarning)
        }

        const bundleFiles = collectExportablePluginFiles(stagingPluginDir, relTarget, {
          excludeDirs: BUNDLE_PLUGIN_EXCLUDED_DIRS,
          rejectGzip: true,
        })
        Object.assign(files, bundleFiles)
        manifestPlugins.push({ id: pluginId, path: relTarget })
      }
    } finally {
      for (const dir of stagingRootsToClean) {
        await rm(dir, { recursive: true, force: true }).catch(() => {})
      }
    }

    // ---- Assemble helmx/kit.json and SKILL.md ----
    const manifest: SkillKitManifest = {
      schemaVersion: SKILL_KIT_SCHEMA_VERSION,
      ...(input.version !== undefined && input.version.trim() !== '' ? { version: input.version.trim() } : {}),
      ...(manifestPlugins.length > 0 ? { plugins: manifestPlugins } : {}),
      ...(manifestProfiles.length > 0 ? { profiles: manifestProfiles } : {}),
      ...(manifestTemplatesPath !== undefined ? { templates: manifestTemplatesPath } : {}),
    }
    files[SKILL_KIT_MANIFEST_PATH] = `${JSON.stringify(manifest, null, 2)}\n`
    files['SKILL.md'] = buildStarterSkillMd(input.skillId, {
      name: input.name,
      description: input.description,
      profileIds,
      templateIds,
      plugins: manifestPlugins,
      includedSkillIds,
    })

    // ---- Enforce total UTF-8 size limit (4 MiB) ----
    const sortedKeys = Object.keys(files).sort(compareCodeUnit)
    const sortedFiles: Record<string, string> = {}
    let totalBytes = 0
    for (const key of sortedKeys) {
      const content = files[key]!
      totalBytes += Buffer.byteLength(content, 'utf8')
      sortedFiles[key] = content
    }
    if (totalBytes > SKILL_KIT_EXPORT_MAX_BYTES) {
      throw new HelmxError(
        'kit_export_too_large',
        `Exported skill kit total size (${totalBytes} bytes) exceeds the ${SKILL_KIT_EXPORT_MAX_BYTES}-byte (4 MiB) limit`,
        413,
        { totalBytes, maxBytes: SKILL_KIT_EXPORT_MAX_BYTES },
      )
    }

    // ---- Tier 1 Secret Gate: registered SecretStash secrets (non-bypassable hard red line) ----
    const secretHitPaths: string[] = []
    for (const key of sortedKeys) {
      if (this.deps.kitSync.containsSecret(key) || this.deps.kitSync.containsSecret(sortedFiles[key]!)) {
        secretHitPaths.push(this.deps.redact(key))
      }
    }
    if (secretHitPaths.length > 0) {
      throw new HelmxError(
        'kit_export_secret_detected',
        `Refusing to export skill kit: registered secret value detected in ${secretHitPaths.join(', ')} (remove secrets before exporting; this guard cannot be bypassed)`,
        422,
        { files: secretHitPaths },
      )
    }

    // ---- Tier 2 Secret Gate: heuristic high-risk patterns (bypassable only with allowSuspectedSecrets: true) ----
    const suspected = scanSuspectedSecrets(sortedFiles).map((finding) => ({
      ...finding,
      path: this.deps.redact(finding.path),
    }))
    if (suspected.length > 0) {
      if (input.allowSuspectedSecrets !== true) {
        const locations = suspected.map((f) => `${f.path}:${f.line} (${f.kind})`).join(', ')
        throw new HelmxError(
          'kit_export_secret_suspected',
          `Suspected secret pattern detected in ${locations}; review these files and pass allowSuspectedSecrets: true only if verified as safe examples`,
          422,
          { findings: suspected },
        )
      }
      warnings.push(
        `allowSuspectedSecrets enabled: bypassed heuristic secret warnings at ${suspected.map((f) => `${f.path}:${f.line}`).join(', ')}`,
      )
    }

    return {
      files: sortedFiles,
      totalBytes,
      warnings,
    }
  }

  private async resolveInstalledPluginDir(
    pluginId: string,
    managedRecord: PluginPackageRecord | undefined,
  ): Promise<string | undefined> {
    if (managedRecord?.installPath !== undefined) {
      try {
        if (lstatSync(managedRecord.installPath).isDirectory()) return managedRecord.installPath
      } catch {
        // Fall through to resolver lookup.
      }
    }
    const resolved = await this.deps.kitSync.resolvePluginSourceDir(pluginId)
    if (resolved !== undefined) return resolved
    const fallback = join(this.deps.kitSync.getInstalledPluginsDir(), pluginId)
    try {
      if (lstatSync(fallback).isDirectory()) return fallback
    } catch {
      // Missing on disk.
    }
    return undefined
  }
}

function aggregateKitStatus(
  hasRecordedBaseline: boolean,
  profiles: readonly SkillKitProfileStatusItem[],
  templates: readonly SkillKitTemplateStatusItem[],
  plugins: readonly SkillKitPluginStatusItem[],
): SkillKitStatus {
  if (!hasRecordedBaseline) {
    if (profiles.length === 0 && templates.length === 0 && plugins.length === 0) {
      return 'up_to_date'
    }
    return 'uninstalled'
  }
  const assetNeedsAttention = (s: SkillKitAssetStatus): boolean =>
    s === 'uninstalled' ||
    s === 'clean_update' ||
    s === 'conflict' ||
    s === 'unmanaged_collision' ||
    s === 'owned_by_other_kit'

  if (profiles.some((p) => assetNeedsAttention(p.status))) return 'outdated'
  if (templates.some((t) => assetNeedsAttention(t.status))) return 'outdated'
  if (
    plugins.some(
      (p) =>
        p.status === 'missing' ||
        p.status === 'source_changed' ||
        p.status === 'remote_plugin_path_unsupported' ||
        p.contentChanged === true,
    )
  ) {
    return 'outdated'
  }
  return 'up_to_date'
}

function assertUniqueIds(ids: readonly string[], kind: 'profile' | 'template'): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const id of ids) {
    if (typeof id !== 'string' || id.trim() === '') {
      throw new HelmxError('validation_error', `${kind} id must be a non-empty string`, 400)
    }
    if (seen.has(id)) {
      throw new HelmxError('kit_duplicate_asset_id', `duplicate ${kind} id in export request: '${id}'`, 400, {
        kind,
        id,
      })
    }
    seen.add(id)
    out.push(id)
  }
  return out
}

function assertUniquePluginInputs(plugins: readonly SkillKitExportPluginInput[]): SkillKitExportPluginInput[] {
  const seen = new Set<string>()
  const out: SkillKitExportPluginInput[] = []
  for (const item of plugins) {
    if (!isJsonObject(item)) {
      throw new HelmxError('validation_error', 'each plugin export entry must be an object', 400)
    }
    const id = item['id']
    const mode = item['mode']
    if (typeof id !== 'string' || !isValidExternalPluginId(id)) {
      throw new HelmxError(
        'validation_error',
        `invalid external plugin id '${String(id)}' (builtin:/core: plugins cannot be exported)`,
        400,
        { pluginId: String(id) },
      )
    }
    if (typeof mode !== 'string' || !PLUGIN_EXPORT_MODE_SET.has(mode)) {
      throw new HelmxError(
        'validation_error',
        `invalid export mode '${String(mode)}' for plugin '${id}' (expected bundle | source | reference)`,
        400,
        { pluginId: id, mode: String(mode) },
      )
    }
    if (seen.has(id)) {
      throw new HelmxError('kit_duplicate_asset_id', `duplicate plugin id in export request: '${id}'`, 400, {
        kind: 'plugin',
        id,
      })
    }
    seen.add(id)
    out.push({
      id,
      mode: mode as SkillKitExportPluginInput['mode'],
      ...(typeof item['source'] === 'string' ? { source: item['source'] } : {}),
    })
  }
  return out
}
