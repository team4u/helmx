/**
 * KitSyncService: companion Skill Kit (`helmx/kit.json`) manifest parsing, baseline ledger
 * reconciliation (`<dataDir>/kits-state.json`), and sanitized three-mode export (`bundle` / `source` / `reference`)
 * with two-tier secret scanning (`SecretStash` hard block + heuristic suspected-secret gate).
 */
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync, realpathSync, type Stats } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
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
  isJsonObject,
  isValidExternalPluginId,
  isValidModelTierId,
  isValidProfileId,
  parseModelTierRef,
  type KitsStateFile,
  type ModelTierSpec,
  type PluginBuildProvider,
  type PluginDoctorReport,
  type PluginPackageRecord,
  type PluginSummary,
  type PortableProfileModelPreset,
  type PortableProfileSnapshot,
  type PortableTemplateModelPreset,
  type PortableTemplateSnapshot,
  type Profile,
  type ProfileStarterPrompt,
  type PromptTemplate,
  type ScopedSkillCatalog,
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
import { FileNotFoundError, FileParseError, atomicWriteJson, readJsonFileOptional, withFileLock } from '@helmx/env-io'
import { DEFAULT_PROFILE_ID, MAX_SKILL_FILE_BYTES, validateProfileInput, validatePromptTemplate } from '@helmx/protocol'
import type { ProfileCatalogPort, SkillReader, TemplateStorePort } from '../platform-ports.js'
import type { SecretStash } from './secret-stash.js'

/** Structural options for `PluginBuildProvider.buildPluginStandaloneBundle` (wired by `@helmx/plugin-build`). */
export interface StandalonePluginBundleOptions {
  readonly pluginDir: string
  readonly outDir: string
  readonly pluginId?: string
  readonly emitGzip?: boolean
}

/** Structural result for `PluginBuildProvider.buildPluginStandaloneBundle`. */
export interface StandalonePluginBundleResult {
  readonly pluginId: string
  readonly outDir: string
  readonly files: readonly string[]
  readonly totalBytes: number
  readonly hasClient: boolean
  readonly sizeWarning?: string
}

type StandaloneBundleCapableBuildProvider = PluginBuildProvider & {
  readonly buildPluginStandaloneBundle?: (
    options: StandalonePluginBundleOptions,
  ) => Promise<StandalonePluginBundleResult>
}

export interface KitScopedSkillsPort {
  listCatalog(input: { nodeId?: string; cwd?: string }): Promise<ScopedSkillCatalog>
  readScoped(input: { skillId: string; path?: string; nodeId?: string; cwd?: string }): Promise<{ text: string }>
}

export interface KitSyncServiceDeps {
  readonly dataDir: string
  readonly externalSkillRoots?: readonly string[]
  /** Platform skill store (reader slice): the kernel never holds a concrete skill service class. */
  readonly skills: Pick<SkillReader, 'list' | 'readFile'> & Partial<Pick<SkillReader, 'get'>>
  readonly scopedSkills?: KitScopedSkillsPort
  readonly profiles: Pick<ProfileCatalogPort, 'list' | 'get' | 'getSystem'>
  readonly templates: Pick<TemplateStorePort, 'list'>
  readonly stash: Pick<SecretStash, 'containsSecret' | 'redact'>
  readonly listPlugins: () => ReadonlyArray<PluginSummary>
  readonly getManagedPluginRecord?: (pluginId: string) => PluginPackageRecord | undefined
  readonly resolvePluginSourceDir?: (pluginId: string) => Promise<string | undefined>
  readonly getRegisteredTiers?: () => Record<string, ModelTierSpec>
  readonly isModelDisabled?: (providerId: string, modelId: string) => boolean
  readonly getBuildProvider?: () => PluginBuildProvider | undefined
  readonly doctorPluginDir?: (dir: string) => Promise<PluginDoctorReport>
  readonly assertWritable?: () => void
  readonly now?: () => number
}

const ALLOWED_MANIFEST_KEYS: ReadonlySet<string> = new Set([
  'schemaVersion',
  'version',
  'plugins',
  'profiles',
  'templates',
])

const ALLOWED_PLUGIN_ENTRY_KEYS: ReadonlySet<string> = new Set(['id', 'source', 'path'])
const ALLOWED_PROFILE_ENTRY_KEYS: ReadonlySet<string> = new Set(['id', 'path'])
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
  return {
    id: template.id,
    label: template.label.trim(),
    prompt: normalizeKitText(template.prompt),
  }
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

function assertLocalDirInsideSkill(skillDir: string, relDir: string, skillId: string): string {
  let rootStat: Stats
  try {
    rootStat = lstatSync(skillDir)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new FileNotFoundError(skillDir)
    }
    throw err
  }
  if (rootStat.isSymbolicLink()) {
    throw new HelmxError(
      'skill_path_escape',
      `skill directory '${skillId}' is a symlink; refusing to read companion kit`,
      403,
      { skillId },
    )
  }
  if (!rootStat.isDirectory()) {
    throw new HelmxError('kit_manifest_invalid', `skill target '${skillId}' is not a directory`, 400, { skillId })
  }
  const skillDirReal = realpathSync(skillDir)
  let current = skillDir
  let lastStat: Stats | undefined
  for (const seg of relDir.split('/')) {
    current = join(current, seg)
    try {
      lastStat = lstatSync(current)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new HelmxError(
          'kit_manifest_invalid',
          `companion kit directory '${relDir}' does not exist in skill '${skillId}'`,
          400,
          { skillId, path: relDir },
        )
      }
      throw err
    }
    if (lastStat.isSymbolicLink()) {
      throw new HelmxError(
        'skill_path_escape',
        `companion kit path '${relDir}' traverses a symlink in skill '${skillId}'`,
        403,
        { skillId, path: relDir },
      )
    }
  }
  if (lastStat === undefined || !lastStat.isDirectory()) {
    throw new HelmxError(
      'kit_manifest_invalid',
      `companion kit path '${relDir}' is not a directory in skill '${skillId}'`,
      400,
      { skillId, path: relDir },
    )
  }
  const targetReal = realpathSync(current)
  if (!isWithin(targetReal, skillDirReal)) {
    throw new HelmxError(
      'skill_path_escape',
      `companion kit directory '${relDir}' escapes skill directory '${skillId}'`,
      403,
      { skillId, path: relDir },
    )
  }
  return targetReal
}

function readLocalFileInsideSkill(skillDir: string, relPath: string, skillId: string): string {
  const safeRel = assertSafeSkillRelativePath(relPath)
  let rootStat: Stats
  try {
    rootStat = lstatSync(skillDir)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new FileNotFoundError(join(skillDir, safeRel))
    }
    throw err
  }
  if (rootStat.isSymbolicLink()) {
    throw new HelmxError(
      'skill_path_escape',
      `skill directory '${skillId}' is a symlink; refusing to read companion kit`,
      403,
      { skillId, path: safeRel },
    )
  }
  const skillDirReal = realpathSync(skillDir)
  let current = skillDir
  let lastStat: Stats | undefined
  for (const seg of safeRel.split('/')) {
    current = join(current, seg)
    try {
      lastStat = lstatSync(current)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new FileNotFoundError(current)
      }
      throw err
    }
    if (lastStat.isSymbolicLink()) {
      throw new HelmxError(
        'skill_path_escape',
        `companion kit file '${safeRel}' traverses a symlink in skill '${skillId}'`,
        403,
        { skillId, path: safeRel },
      )
    }
  }
  if (lastStat === undefined || !lastStat.isFile()) {
    throw new HelmxError(
      'kit_manifest_invalid',
      `companion kit path '${safeRel}' is not a regular file in skill '${skillId}'`,
      400,
      { skillId, path: safeRel },
    )
  }
  const targetReal = realpathSync(current)
  if (!isWithin(targetReal, skillDirReal)) {
    throw new HelmxError(
      'skill_path_escape',
      `companion kit file '${safeRel}' escapes skill directory '${skillId}'`,
      403,
      { skillId, path: safeRel },
    )
  }
  if (lastStat.size > MAX_SKILL_FILE_BYTES) {
    throw new HelmxError(
      'skill_file_too_large',
      `companion kit file '${skillId}/${safeRel}' exceeds ${MAX_SKILL_FILE_BYTES} bytes`,
      413,
      { skillId, path: safeRel, size: lastStat.size, maxBytes: MAX_SKILL_FILE_BYTES },
    )
  }
  const buf = readFileSync(current)
  if (buf.byteLength > MAX_SKILL_FILE_BYTES) {
    throw new HelmxError(
      'skill_file_too_large',
      `companion kit file '${skillId}/${safeRel}' exceeds ${MAX_SKILL_FILE_BYTES} bytes`,
      413,
      { skillId, path: safeRel, size: buf.byteLength, maxBytes: MAX_SKILL_FILE_BYTES },
    )
  }
  return buf.toString('utf8')
}

/**
 * Verify an embedded local plugin directory contains no symlinks and compute a deterministic SHA-256
 * digest over its relevant files so upstream code edits surface as `contentChanged: true`.
 */
function hashAndVerifyEmbeddedPluginDir(pluginDirReal: string, skillId: string, relDir: string): string {
  const entriesList: Array<{ rel: string; abs: string }> = []
  const walk = (dir: string, prefix: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true })
    entries.sort((a, b) => compareCodeUnit(a.name, b.name))
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      const abs = join(dir, entry.name)
      const st = lstatSync(abs)
      if (st.isSymbolicLink()) {
        throw new HelmxError(
          'skill_path_escape',
          `embedded plugin directory '${relDir}' in skill '${skillId}' contains symlink '${rel}'`,
          403,
          { skillId, path: `${relDir}/${rel}` },
        )
      }
      if (st.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '__pycache__') continue
        walk(abs, rel)
      } else if (st.isFile()) {
        if (entry.name.endsWith('.gz')) continue
        const fileReal = realpathSync(abs)
        if (!isWithin(fileReal, pluginDirReal)) {
          throw new HelmxError(
            'skill_path_escape',
            `embedded plugin file '${rel}' escapes '${relDir}' in skill '${skillId}'`,
            403,
            { skillId, path: `${relDir}/${rel}` },
          )
        }
        entriesList.push({ rel, abs })
      }
    }
  }
  walk(pluginDirReal, '')
  entriesList.sort((a, b) => compareCodeUnit(a.rel, b.rel))
  const hash = createHash('sha256')
  for (const item of entriesList) {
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
    throw new HelmxError(
      'kit_export_binary_file',
      `Exported kit file '${relPath}' is not valid UTF-8 text`,
      422,
      { path: relPath },
    )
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
  const rootReal = realpathSync(rootDir)
  const collected: Record<string, string> = {}

  const walk = (dir: string, prefix: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true })
    entries.sort((a, b) => compareCodeUnit(a.name, b.name))
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      const abs = join(dir, entry.name)
      const st = lstatSync(abs)
      if (st.isSymbolicLink()) {
        throw new HelmxError(
          'skill_path_escape',
          `Refusing to export symlink '${rel}' inside plugin directory`,
          403,
          { path: `${targetPrefix}/${rel}` },
        )
      }
      if (st.isDirectory()) {
        if (options.excludeDirs.has(entry.name)) continue
        walk(abs, rel)
      } else if (st.isFile()) {
        if (entry.name.endsWith('.gz')) {
          if (options.rejectGzip) {
            throw new HelmxError(
              'kit_export_binary_file',
              `Bundle output unexpectedly emitted binary .gz artifact '${rel}' (emitGzip must be false)`,
              422,
              { path: `${targetPrefix}/${rel}` },
            )
          }
          continue
        }
        const fileReal = realpathSync(abs)
        if (!isWithin(fileReal, rootReal)) {
          throw new HelmxError(
            'skill_path_escape',
            `Plugin file '${rel}' escapes plugin root directory`,
            403,
            { path: `${targetPrefix}/${rel}` },
          )
        }
        const safeOutRel = assertSafeSkillRelativePath(`${targetPrefix}/${rel}`)
        const buf = readFileSync(abs)
        collected[safeOutRel] = decodeUtf8OrThrow(buf, safeOutRel)
      }
    }
  }
  walk(rootReal, '')
  return collected
}

// ---------------------------------------------------------------------------
// `kits-state.json` strict parser (`500 config_corrupt` on any structural fault)
// ---------------------------------------------------------------------------

function corruptState(detail: string): never {
  throw new HelmxError('config_corrupt', `kits-state.json is corrupt: ${detail}`, 500)
}

function parseKitsStateFile(raw: unknown): KitsStateFile {
  if (raw === undefined) {
    return { schemaVersion: SKILL_KIT_SCHEMA_VERSION, kits: {} }
  }
  if (!isJsonObject(raw)) {
    corruptState('root must be a JSON object')
  }
  if (raw['schemaVersion'] !== SKILL_KIT_SCHEMA_VERSION) {
    corruptState(`unsupported schemaVersion ${String(raw['schemaVersion'])} (expected ${SKILL_KIT_SCHEMA_VERSION})`)
  }
  const rawKits = raw['kits']
  if (!isJsonObject(rawKits)) {
    corruptState('kits must be an object')
  }
  const kits: Record<string, SyncedKitState> = {}
  for (const [skillId, rawKit] of Object.entries(rawKits)) {
    if (!isJsonObject(rawKit)) corruptState(`kits['${skillId}'] must be an object`)
    if (rawKit['skillId'] !== skillId) {
      corruptState(`kits['${skillId}'].skillId mismatch (got ${String(rawKit['skillId'])})`)
    }
    if (typeof rawKit['syncedAt'] !== 'number' || !Number.isFinite(rawKit['syncedAt'])) {
      corruptState(`kits['${skillId}'].syncedAt must be a finite number`)
    }
    const rawProfiles = rawKit['profiles']
    const rawTemplates = rawKit['templates']
    const rawPlugins = rawKit['plugins']
    if (!isJsonObject(rawProfiles)) corruptState(`kits['${skillId}'].profiles must be an object`)
    if (!isJsonObject(rawTemplates)) corruptState(`kits['${skillId}'].templates must be an object`)
    if (!isJsonObject(rawPlugins)) corruptState(`kits['${skillId}'].plugins must be an object`)

    const profiles: Record<string, SyncedKitProfileRecord> = {}
    for (const [profileId, rec] of Object.entries(rawProfiles)) {
      if (!isJsonObject(rec)) corruptState(`kits['${skillId}'].profiles['${profileId}'] must be an object`)
      if (typeof rec['baseDigest'] !== 'string' || rec['baseDigest'].length === 0) {
        corruptState(`kits['${skillId}'].profiles['${profileId}'].baseDigest must be a non-empty string`)
      }
      const base = rec['base']
      if (!isJsonObject(base) || base['id'] !== profileId || typeof base['system'] !== 'string') {
        corruptState(`kits['${skillId}'].profiles['${profileId}'].base has invalid snapshot shape`)
      }
      if (rec['baseModelPreset'] !== undefined && !isJsonObject(rec['baseModelPreset'])) {
        corruptState(`kits['${skillId}'].profiles['${profileId}'].baseModelPreset must be an object`)
      }
      profiles[profileId] = {
        baseDigest: rec['baseDigest'],
        base: base as unknown as PortableProfileSnapshot,
        ...(rec['baseModelPreset'] !== undefined
          ? { baseModelPreset: rec['baseModelPreset'] as unknown as PortableProfileModelPreset }
          : {}),
      }
    }

    const templates: Record<string, SyncedKitTemplateRecord> = {}
    for (const [templateId, rec] of Object.entries(rawTemplates)) {
      if (!isJsonObject(rec)) corruptState(`kits['${skillId}'].templates['${templateId}'] must be an object`)
      if (typeof rec['baseDigest'] !== 'string' || rec['baseDigest'].length === 0) {
        corruptState(`kits['${skillId}'].templates['${templateId}'].baseDigest must be a non-empty string`)
      }
      const base = rec['base']
      if (
        !isJsonObject(base) ||
        base['id'] !== templateId ||
        typeof base['label'] !== 'string' ||
        typeof base['prompt'] !== 'string'
      ) {
        corruptState(`kits['${skillId}'].templates['${templateId}'].base has invalid snapshot shape`)
      }
      if (rec['baseModelPreset'] !== undefined && !isJsonObject(rec['baseModelPreset'])) {
        corruptState(`kits['${skillId}'].templates['${templateId}'].baseModelPreset must be an object`)
      }
      templates[templateId] = {
        baseDigest: rec['baseDigest'],
        base: base as unknown as PortableTemplateSnapshot,
        ...(rec['baseModelPreset'] !== undefined
          ? { baseModelPreset: rec['baseModelPreset'] as unknown as PortableTemplateModelPreset }
          : {}),
      }
    }

    const plugins: Record<string, SyncedKitPluginRecord> = {}
    for (const [pluginId, rec] of Object.entries(rawPlugins)) {
      if (!isJsonObject(rec)) corruptState(`kits['${skillId}'].plugins['${pluginId}'] must be an object`)
      if (typeof rec['approvedSourceKey'] !== 'string' || rec['approvedSourceKey'].length === 0) {
        corruptState(`kits['${skillId}'].plugins['${pluginId}'].approvedSourceKey must be a non-empty string`)
      }
      if (rec['embeddedDigest'] !== undefined && typeof rec['embeddedDigest'] !== 'string') {
        corruptState(`kits['${skillId}'].plugins['${pluginId}'].embeddedDigest must be a string`)
      }
      plugins[pluginId] = {
        approvedSourceKey: rec['approvedSourceKey'],
        ...(rec['embeddedDigest'] !== undefined ? { embeddedDigest: rec['embeddedDigest'] } : {}),
      }
    }

    kits[skillId] = {
      skillId,
      syncedAt: rawKit['syncedAt'],
      profiles,
      templates,
      plugins,
    }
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

function parseKitManifestJson(rawText: string, skillId: string): SkillKitManifest {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch (err) {
    throw new HelmxError(
      'kit_manifest_invalid',
      `invalid JSON in ${SKILL_KIT_MANIFEST_PATH} of skill '${skillId}': ${err instanceof Error ? err.message : String(err)}`,
      400,
      { skillId },
    )
  }
  if (!isJsonObject(parsed)) {
    throw new HelmxError('kit_manifest_invalid', `${SKILL_KIT_MANIFEST_PATH} must be a JSON object`, 400, { skillId })
  }
  for (const key of Object.keys(parsed)) {
    if (!ALLOWED_MANIFEST_KEYS.has(key)) {
      throw new HelmxError(
        'kit_manifest_invalid',
        `${SKILL_KIT_MANIFEST_PATH} contains unknown field '${key}'`,
        400,
        { skillId, field: key },
      )
    }
  }
  if (parsed['schemaVersion'] !== SKILL_KIT_SCHEMA_VERSION) {
    throw new HelmxError(
      'kit_manifest_invalid',
      `${SKILL_KIT_MANIFEST_PATH} schemaVersion must be ${SKILL_KIT_SCHEMA_VERSION} (got ${String(parsed['schemaVersion'])})`,
      400,
      { skillId, schemaVersion: parsed['schemaVersion'] },
    )
  }

  let version: string | undefined
  if (parsed['version'] !== undefined) {
    if (typeof parsed['version'] !== 'string' || parsed['version'].trim() === '') {
      throw new HelmxError('kit_manifest_invalid', `${SKILL_KIT_MANIFEST_PATH} version must be a non-empty string`, 400, {
        skillId,
      })
    }
    version = parsed['version'].trim()
  }

  let plugins: SkillKitPluginEntry[] | undefined
  if (parsed['plugins'] !== undefined) {
    if (!Array.isArray(parsed['plugins'])) {
      throw new HelmxError('kit_manifest_invalid', `${SKILL_KIT_MANIFEST_PATH} plugins must be an array`, 400, {
        skillId,
      })
    }
    const seenPlugins = new Set<string>()
    plugins = []
    for (let i = 0; i < parsed['plugins'].length; i++) {
      const item = parsed['plugins'][i]
      if (!isJsonObject(item)) {
        throw new HelmxError('kit_manifest_invalid', `plugins[${i}] must be a JSON object`, 400, { skillId, index: i })
      }
      for (const key of Object.keys(item)) {
        if (!ALLOWED_PLUGIN_ENTRY_KEYS.has(key)) {
          throw new HelmxError('kit_manifest_invalid', `plugins[${i}] contains unknown field '${key}'`, 400, {
            skillId,
            index: i,
            field: key,
          })
        }
      }
      const id = item['id']
      if (typeof id !== 'string' || !isValidExternalPluginId(id)) {
        throw new HelmxError(
          'kit_manifest_invalid',
          `plugins[${i}].id '${String(id)}' is invalid (must be an external plugin ID; builtin:/core: forbidden)`,
          400,
          { skillId, index: i, pluginId: String(id) },
        )
      }
      if (seenPlugins.has(id)) {
        throw new HelmxError(
          'kit_duplicate_asset_id',
          `${SKILL_KIT_MANIFEST_PATH} declares duplicate plugin id '${id}'`,
          400,
          { skillId, kind: 'plugin', id },
        )
      }
      seenPlugins.add(id)

      const hasSource = item['source'] !== undefined
      const hasPath = item['path'] !== undefined
      if (hasSource === hasPath) {
        throw new HelmxError(
          'kit_manifest_invalid',
          `plugins[${i}] ('${id}') must declare exactly one of 'source' or 'path'`,
          400,
          { skillId, pluginId: id },
        )
      }
      if (hasSource) {
        const source = assertRemotePluginSource(item['source'], 'kit_manifest_invalid')
        plugins.push({ id, source })
      } else {
        const relPath = assertSafeKitRelativePath(item['path'], `plugins[${i}].path`)
        plugins.push({ id, path: relPath })
      }
    }
  }

  let profiles: SkillKitProfileEntry[] | undefined
  if (parsed['profiles'] !== undefined) {
    if (!Array.isArray(parsed['profiles'])) {
      throw new HelmxError('kit_manifest_invalid', `${SKILL_KIT_MANIFEST_PATH} profiles must be an array`, 400, {
        skillId,
      })
    }
    const seenProfiles = new Set<string>()
    profiles = []
    for (let i = 0; i < parsed['profiles'].length; i++) {
      const item = parsed['profiles'][i]
      if (!isJsonObject(item)) {
        throw new HelmxError('kit_manifest_invalid', `profiles[${i}] must be a JSON object`, 400, { skillId, index: i })
      }
      for (const key of Object.keys(item)) {
        if (!ALLOWED_PROFILE_ENTRY_KEYS.has(key)) {
          throw new HelmxError('kit_manifest_invalid', `profiles[${i}] contains unknown field '${key}'`, 400, {
            skillId,
            index: i,
            field: key,
          })
        }
      }
      const id = item['id']
      if (typeof id !== 'string' || !isValidProfileId(id)) {
        throw new HelmxError(
          'kit_manifest_invalid',
          `profiles[${i}].id '${String(id)}' is not a valid profile ID`,
          400,
          { skillId, index: i, profileId: String(id) },
        )
      }
      if (id === DEFAULT_PROFILE_ID) {
        throw new HelmxError(
          'kit_manifest_invalid',
          `companion kit cannot target reserved default profile '${DEFAULT_PROFILE_ID}'`,
          400,
          { skillId, profileId: id },
        )
      }
      if (seenProfiles.has(id)) {
        throw new HelmxError(
          'kit_duplicate_asset_id',
          `${SKILL_KIT_MANIFEST_PATH} declares duplicate profile id '${id}'`,
          400,
          { skillId, kind: 'profile', id },
        )
      }
      seenProfiles.add(id)
      const relPath = assertSafeKitRelativePath(item['path'], `profiles[${i}].path`)
      profiles.push({ id, path: relPath })
    }
  }

  let templates: string | undefined
  if (parsed['templates'] !== undefined) {
    templates = assertSafeKitRelativePath(parsed['templates'], 'templates')
  }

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
  let raw: unknown
  try {
    raw = JSON.parse(profileJsonText)
  } catch (err) {
    throw new HelmxError(
      'kit_manifest_invalid',
      `invalid JSON in '${entry.path}/profile.json': ${err instanceof Error ? err.message : String(err)}`,
      400,
      { skillId, profileId: entry.id, path: `${entry.path}/profile.json` },
    )
  }
  if (!isJsonObject(raw)) {
    throw new HelmxError('kit_manifest_invalid', `'${entry.path}/profile.json' must be a JSON object`, 400, {
      skillId,
      profileId: entry.id,
    })
  }
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_PROFILE_FIELD_SET.has(key)) {
      throw new HelmxError(
        'kit_manifest_invalid',
        `companion profile '${entry.id}' cannot declare forbidden field '${key}' in profile.json`,
        400,
        { skillId, profileId: entry.id, field: key },
      )
    }
  }
  if (Object.hasOwn(raw, 'id') && raw['id'] !== entry.id) {
    throw new HelmxError(
      'kit_manifest_invalid',
      `companion profile '${entry.id}' profile.json.id ('${String(raw['id'])}') does not match kit.json entry id`,
      400,
      { skillId, profileId: entry.id },
    )
  }

  let modelHint: string | undefined
  const cleaned: Record<string, unknown> = { ...raw, id: entry.id }
  if (Object.hasOwn(cleaned, 'modelHint')) {
    if (typeof cleaned['modelHint'] !== 'string') {
      throw new HelmxError('kit_manifest_invalid', `companion profile '${entry.id}' modelHint must be a string`, 400, {
        skillId,
        profileId: entry.id,
      })
    }
    if (cleaned['modelHint'].trim() !== '') modelHint = cleaned['modelHint'].trim()
    delete cleaned['modelHint']
  }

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

  const preset: PortableProfileModelPreset = {}
  if (validated.model !== undefined && validated.model !== '') {
    const tierId = parseModelTierRef(validated.model)
    if (tierId !== undefined) {
      if (!isValidModelTierId(tierId)) {
        throw new HelmxError(
          'kit_manifest_invalid',
          `companion profile '${entry.id}' has invalid tier model reference '${validated.model}'`,
          400,
          { skillId, profileId: entry.id, model: validated.model },
        )
      }
      preset.model = validated.model
    } else if (modelHint === undefined) {
      // Concrete provider/model references are host-specific (L2); downgrade to read-only hint rather than auto-syncing.
      modelHint = validated.model
    }
  }
  if (validated.thinkingLevel !== undefined && validated.thinkingLevel !== '') {
    preset.thinkingLevel = validated.thinkingLevel
  }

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
  let raw: unknown
  try {
    raw = JSON.parse(templatesJsonText)
  } catch (err) {
    throw new HelmxError(
      'kit_manifest_invalid',
      `invalid JSON in '${templatesPath}': ${err instanceof Error ? err.message : String(err)}`,
      400,
      { skillId, path: templatesPath },
    )
  }
  if (!isJsonObject(raw)) {
    throw new HelmxError('kit_manifest_invalid', `'${templatesPath}' must be a JSON object`, 400, {
      skillId,
      path: templatesPath,
    })
  }
  for (const key of Object.keys(raw)) {
    if (key !== 'templates') {
      throw new HelmxError(
        'kit_manifest_invalid',
        `'${templatesPath}' contains unknown top-level field '${key}'`,
        400,
        { skillId, path: templatesPath, field: key },
      )
    }
  }
  const list = raw['templates']
  if (!Array.isArray(list)) {
    throw new HelmxError('kit_manifest_invalid', `'${templatesPath}' must declare a templates array`, 400, {
      skillId,
      path: templatesPath,
    })
  }
  if (list.length > GLOBAL_TEMPLATES_MAX_ITEMS) {
    throw new HelmxError(
      'kit_manifest_invalid',
      `'${templatesPath}' exceeds maximum of ${GLOBAL_TEMPLATES_MAX_ITEMS} templates`,
      400,
      { skillId, path: templatesPath, count: list.length },
    )
  }

  const seenIds = new Set<string>()
  const out: LoadedUpstreamTemplate[] = []
  for (let i = 0; i < list.length; i++) {
    const item = list[i]
    if (!isJsonObject(item)) {
      throw new HelmxError('kit_manifest_invalid', `'${templatesPath}' templates[${i}] must be a JSON object`, 400, {
        skillId,
        path: templatesPath,
        index: i,
      })
    }
    let modelHint: string | undefined
    const cleaned: Record<string, unknown> = { ...item }
    if (Object.hasOwn(cleaned, 'modelHint')) {
      if (typeof cleaned['modelHint'] !== 'string') {
        throw new HelmxError(
          'kit_manifest_invalid',
          `'${templatesPath}' templates[${i}].modelHint must be a string`,
          400,
          { skillId, path: templatesPath, index: i },
        )
      }
      if (cleaned['modelHint'].trim() !== '') modelHint = cleaned['modelHint'].trim()
      delete cleaned['modelHint']
    }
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

    const preset: PortableTemplateModelPreset = {}
    if (validated.model !== undefined && validated.model !== '') {
      const tierId = parseModelTierRef(validated.model)
      if (tierId !== undefined) {
        if (!isValidModelTierId(tierId)) {
          throw new HelmxError(
            'kit_manifest_invalid',
            `companion template '${validated.id}' has invalid tier model reference '${validated.model}'`,
            400,
            { skillId, templateId: validated.id, model: validated.model },
          )
        }
        preset.model = validated.model
      } else if (modelHint === undefined) {
        modelHint = validated.model
      }
    }
    if (validated.thinkingLevel !== undefined && validated.thinkingLevel !== '') {
      preset.thinkingLevel = validated.thinkingLevel
    }
    if (validated.modelScope !== undefined && (preset.model !== undefined || preset.thinkingLevel !== undefined)) {
      preset.modelScope = validated.modelScope
    }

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
// KitSyncService
// ---------------------------------------------------------------------------

export class KitSyncService {
  private readonly statePath: string

  constructor(private readonly deps: KitSyncServiceDeps) {
    this.statePath = join(deps.dataDir, 'kits-state.json')
  }

  private async readStateUnlocked(): Promise<KitsStateFile> {
    let raw: unknown
    try {
      raw = await readJsonFileOptional(this.statePath)
    } catch (err) {
      if (err instanceof FileParseError) {
        corruptState(err.message)
      }
      throw err
    }
    return parseKitsStateFile(raw)
  }

  async readState(): Promise<KitsStateFile> {
    return withFileLock(this.statePath, () => this.readStateUnlocked())
  }

  private resolveLocalSkillDir(
    skill: SkillSummary,
    scope: { nodeId?: string; cwd?: string },
  ): string | undefined {
    if (skill.source === undefined || skill.source === 'data') {
      return join(this.deps.dataDir, 'skills', skill.id)
    }
    if (skill.source === 'agents') {
      for (const root of this.deps.externalSkillRoots ?? []) {
        const candidate = join(root, skill.id)
        try {
          lstatSync(candidate)
          return candidate
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue
          throw err
        }
      }
      return undefined
    }
    if (skill.source === 'node') {
      if ((scope.nodeId ?? 'local') === 'local' && scope.cwd !== undefined && scope.cwd !== '') {
        return join(scope.cwd, '.helmx', 'skills', skill.id)
      }
      return undefined
    }
    return undefined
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

  private async discoverSkills(scope: { nodeId?: string; cwd?: string }): Promise<SkillSummary[]> {
    if (scope.cwd !== undefined && scope.nodeId === undefined) {
      throw new HelmxError('validation_error', 'cwd requires an explicit nodeId', 400, { cwd: scope.cwd })
    }
    if (scope.nodeId !== undefined) {
      if (this.deps.scopedSkills === undefined) {
        throw new HelmxError('unsupported', 'scoped skill catalog service is not available', 501)
      }
      const catalog = await this.deps.scopedSkills.listCatalog({
        nodeId: scope.nodeId,
        ...(scope.cwd !== undefined ? { cwd: scope.cwd } : {}),
      })
      return catalog.skills
    }
    return this.deps.skills.list()
  }

  private async loadKitBundle(
    skill: SkillSummary,
    scope: { nodeId?: string; cwd?: string },
  ): Promise<LoadedKitBundle> {
    const localSkillDir = this.resolveLocalSkillDir(skill, scope)
    const readFile = async (relPath: string): Promise<string> => {
      if (localSkillDir !== undefined) {
        try {
          return readLocalFileInsideSkill(localSkillDir, relPath, skill.id)
        } catch (err) {
          if (err instanceof FileNotFoundError) {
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
      if (this.deps.scopedSkills === undefined || scope.nodeId === undefined) {
        throw new HelmxError('unsupported', 'scoped skill reader is not available for remote kit', 501)
      }
      try {
        const res = await this.deps.scopedSkills.readScoped({
          skillId: skill.id,
          path: relPath,
          nodeId: scope.nodeId,
          ...(scope.cwd !== undefined ? { cwd: scope.cwd } : {}),
        })
        return res.text
      } catch (err) {
        if (err instanceof HelmxError && err.code === 'not_found') {
          throw new HelmxError(
            'kit_manifest_invalid',
            `companion kit file '${relPath}' not found in skill '${skill.id}'`,
            400,
            { skillId: skill.id, path: relPath },
          )
        }
        if (err instanceof FileNotFoundError) {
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
    if (this.deps.isModelDisabled !== undefined) {
      const slash = spec.model.indexOf('/')
      if (slash > 0 && slash < spec.model.length - 1) {
        if (this.deps.isModelDisabled(spec.model.slice(0, slash), spec.model.slice(slash + 1))) {
          return tierId
        }
      }
    }
    return undefined
  }

  /** Scan visible skills containing `helmx/kit.json` and return deterministic reconciliation diffs. */
  async listStatus(scope: { nodeId?: string; cwd?: string } = {}): Promise<SkillKitsStatusResponse> {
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
    const localTemplates = await this.deps.templates.list()
    const localTemplateById = new Map(localTemplates.map((t) => [t.id, t]))
    const installedPluginsById = new Map(this.deps.listPlugins().map((p) => [p.id, p]))
    const registeredTiers = this.deps.getRegisteredTiers?.() ?? {}

    const kits: SkillKitStatusSummary[] = []

    for (const skill of visibleSkills) {
      const localSkillDir = this.resolveLocalSkillDir(skill, scope)
      if (!this.hasKitCandidate(skill, localSkillDir)) continue

      let bundle: LoadedKitBundle
      try {
        bundle = await this.loadKitBundle(skill, scope)
      } catch (err) {
        const message = this.deps.stash.redact(err instanceof Error ? err.message : String(err))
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

      // ---- Reconcile profiles ----
      const profileItems: SkillKitProfileStatusItem[] = []
      for (const upstream of bundle.profiles) {
        const otherOwner = profileOwnerById.get(upstream.id)
        const baseRec = prevKitState?.profiles[upstream.id]
        const localProfile = localProfileById.get(upstream.id)
        const missingTier = this.resolveMissingTier(upstream.modelPreset?.model, registeredTiers)

        if (otherOwner !== undefined && otherOwner !== skill.id) {
          profileItems.push({
            id: upstream.id,
            status: 'owned_by_other_kit',
            ownerSkillId: otherOwner,
            upstream: upstream.snapshot,
            ...(upstream.modelPreset !== undefined ? { upstreamModelPreset: upstream.modelPreset } : {}),
            ...(upstream.modelHint !== undefined ? { modelHint: upstream.modelHint } : {}),
            ...(missingTier !== undefined ? { missingTier } : {}),
          })
          continue
        }

        let localSnapshot: PortableProfileSnapshot | undefined
        let localDigest: string | undefined
        let localModelPreset: PortableProfileModelPreset | undefined
        if (localProfile !== undefined) {
          let localSystem = ''
          try {
            localSystem = await this.deps.profiles.getSystem(localProfile.id)
          } catch (err) {
            if (!(err instanceof FileNotFoundError)) throw err
          }
          localSnapshot = toPortableProfileSnapshot(localProfile, localSystem)
          localDigest = computeKitDigest(localSnapshot)
          localModelPreset = extractLocalProfileModelPreset(localProfile)
        }

        let status: SkillKitAssetStatus
        let modelPresetSyncable = false

        if (baseRec === undefined) {
          if (localProfile === undefined) {
            status = 'uninstalled'
            modelPresetSyncable = upstream.modelPreset !== undefined && missingTier === undefined
          } else {
            status = 'unmanaged_collision'
          }
        } else if (localProfile === undefined) {
          status = 'deleted_locally'
        } else {
          const localChanged = localDigest !== baseRec.baseDigest
          const upstreamChanged = upstream.digest !== baseRec.baseDigest
          const presetChanged = !presetsEqual(upstream.modelPreset, baseRec.baseModelPreset)
          const localPresetUnmodified = presetsEqual(localModelPreset, baseRec.baseModelPreset)
          modelPresetSyncable =
            upstream.modelPreset !== undefined &&
            missingTier === undefined &&
            localPresetUnmodified

          if (!localChanged && !upstreamChanged) {
            status = presetChanged && modelPresetSyncable ? 'clean_update' : 'up_to_date'
          } else if (localChanged && !upstreamChanged) {
            status = 'local_ahead'
          } else if (!localChanged && upstreamChanged) {
            status = 'clean_update'
          } else {
            status = 'conflict'
          }
        }

        profileItems.push({
          id: upstream.id,
          status,
          ...(localProfile?.managedByPlugin !== undefined ? { managedByPlugin: localProfile.managedByPlugin } : {}),
          upstream: upstream.snapshot,
          ...(status === 'conflict' && baseRec !== undefined ? { base: baseRec.base } : {}),
          ...(localSnapshot !== undefined && (status === 'conflict' || status === 'unmanaged_collision' || status === 'local_ahead')
            ? { local: localSnapshot }
            : {}),
          ...(upstream.modelPreset !== undefined ? { upstreamModelPreset: upstream.modelPreset } : {}),
          ...(baseRec?.baseModelPreset !== undefined ? { baseModelPreset: baseRec.baseModelPreset } : {}),
          ...(localModelPreset !== undefined ? { localModelPreset } : {}),
          ...(modelPresetSyncable ? { modelPresetSyncable: true } : {}),
          ...(upstream.modelHint !== undefined ? { modelHint: upstream.modelHint } : {}),
          ...(missingTier !== undefined ? { missingTier } : {}),
        })
      }

      // ---- Reconcile global prompt templates ----
      const templateItems: SkillKitTemplateStatusItem[] = []
      for (const upstream of bundle.templates) {
        const otherOwner = templateOwnerById.get(upstream.id)
        const baseRec = prevKitState?.templates[upstream.id]
        const localTemplate = localTemplateById.get(upstream.id)
        const missingTier = this.resolveMissingTier(upstream.modelPreset?.model, registeredTiers)

        if (otherOwner !== undefined && otherOwner !== skill.id) {
          templateItems.push({
            id: upstream.id,
            status: 'owned_by_other_kit',
            ownerSkillId: otherOwner,
            upstream: upstream.snapshot,
            ...(upstream.modelPreset !== undefined ? { upstreamModelPreset: upstream.modelPreset } : {}),
            ...(upstream.modelHint !== undefined ? { modelHint: upstream.modelHint } : {}),
            ...(missingTier !== undefined ? { missingTier } : {}),
          })
          continue
        }

        let localSnapshot: PortableTemplateSnapshot | undefined
        let localDigest: string | undefined
        let localModelPreset: PortableTemplateModelPreset | undefined
        if (localTemplate !== undefined) {
          localSnapshot = toPortableTemplateSnapshot(localTemplate)
          localDigest = computeKitDigest(localSnapshot)
          localModelPreset = extractLocalTemplateModelPreset(localTemplate)
        }

        let status: SkillKitAssetStatus
        let modelPresetSyncable = false

        if (baseRec === undefined) {
          if (localTemplate === undefined) {
            status = 'uninstalled'
            modelPresetSyncable = upstream.modelPreset !== undefined && missingTier === undefined
          } else {
            status = 'unmanaged_collision'
          }
        } else if (localTemplate === undefined) {
          status = 'deleted_locally'
        } else {
          const localChanged = localDigest !== baseRec.baseDigest
          const upstreamChanged = upstream.digest !== baseRec.baseDigest
          const presetChanged = !presetsEqual(upstream.modelPreset, baseRec.baseModelPreset)
          const localPresetUnmodified = presetsEqual(localModelPreset, baseRec.baseModelPreset)
          modelPresetSyncable =
            upstream.modelPreset !== undefined &&
            missingTier === undefined &&
            localPresetUnmodified

          if (!localChanged && !upstreamChanged) {
            status = presetChanged && modelPresetSyncable ? 'clean_update' : 'up_to_date'
          } else if (localChanged && !upstreamChanged) {
            status = 'local_ahead'
          } else if (!localChanged && upstreamChanged) {
            status = 'clean_update'
          } else {
            status = 'conflict'
          }
        }

        templateItems.push({
          id: upstream.id,
          status,
          upstream: upstream.snapshot,
          ...(status === 'conflict' && baseRec !== undefined ? { base: baseRec.base } : {}),
          ...(localSnapshot !== undefined && (status === 'conflict' || status === 'unmanaged_collision' || status === 'local_ahead')
            ? { local: localSnapshot }
            : {}),
          ...(upstream.modelPreset !== undefined ? { upstreamModelPreset: upstream.modelPreset } : {}),
          ...(baseRec?.baseModelPreset !== undefined ? { baseModelPreset: baseRec.baseModelPreset } : {}),
          ...(localModelPreset !== undefined ? { localModelPreset } : {}),
          ...(modelPresetSyncable ? { modelPresetSyncable: true } : {}),
          ...(upstream.modelHint !== undefined ? { modelHint: upstream.modelHint } : {}),
          ...(missingTier !== undefined ? { missingTier } : {}),
        })
      }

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
        const managedRecord = this.deps.getManagedPluginRecord?.(upstream.id)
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
    this.deps.assertWritable?.()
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
      await withFileLock(this.statePath, async () => {
        const stateFile = await this.readStateUnlocked()
        if (Object.hasOwn(stateFile.kits, input.id)) {
          delete stateFile.kits[input.id]
          await atomicWriteJson(this.statePath, stateFile)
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
    for (const id of input.profiles ?? []) {
      if (!upstreamProfileMap.has(id)) {
        throw new HelmxError(
          'validation_error',
          `profile '${id}' is not declared in '${input.id}' ${SKILL_KIT_MANIFEST_PATH}`,
          400,
          { skillId: input.id, profileId: id },
        )
      }
    }
    for (const id of input.templates ?? []) {
      if (!upstreamTemplateMap.has(id)) {
        throw new HelmxError(
          'validation_error',
          `template '${id}' is not declared in '${input.id}' ${SKILL_KIT_MANIFEST_PATH}`,
          400,
          { skillId: input.id, templateId: id },
        )
      }
    }
    for (const id of input.plugins ?? []) {
      if (!upstreamPluginMap.has(id)) {
        throw new HelmxError(
          'validation_error',
          `plugin '${id}' is not declared in '${input.id}' ${SKILL_KIT_MANIFEST_PATH}`,
          400,
          { skillId: input.id, pluginId: id },
        )
      }
    }

    const localProfiles = await this.deps.profiles.list()
    const localProfileById = new Map(localProfiles.map((p) => [p.id, p]))
    const localTemplates = await this.deps.templates.list()
    const localTemplateById = new Map(localTemplates.map((t) => [t.id, t]))
    const installedPluginsById = new Map(this.deps.listPlugins().map((p) => [p.id, p]))

    const explicitProfiles = input.profiles !== undefined ? new Set(input.profiles) : undefined
    const explicitTemplates = input.templates !== undefined ? new Set(input.templates) : undefined
    const explicitPlugins = input.plugins !== undefined ? new Set(input.plugins) : undefined

    const nextState = await withFileLock(this.statePath, async () => {
      const stateFile = await this.readStateUnlocked()
      const prevKit = stateFile.kits[input.id]

      const profileOwnerById = new Map<string, string>()
      const templateOwnerById = new Map<string, string>()
      for (const [ownerSkillId, kitState] of Object.entries(stateFile.kits)) {
        if (ownerSkillId === input.id) continue
        for (const pid of Object.keys(kitState.profiles)) profileOwnerById.set(pid, ownerSkillId)
        for (const tid of Object.keys(kitState.templates)) templateOwnerById.set(tid, ownerSkillId)
      }

      const nextProfiles: Record<string, SyncedKitProfileRecord> = {}
      for (const upstream of bundle.profiles) {
        const otherOwner = profileOwnerById.get(upstream.id)
        const selected = explicitProfiles === undefined || explicitProfiles.has(upstream.id)
        const localProfile = localProfileById.get(upstream.id)

        if (!selected) {
          if (prevKit?.profiles[upstream.id] !== undefined) {
            nextProfiles[upstream.id] = prevKit.profiles[upstream.id]!
          }
          continue
        }
        if (otherOwner !== undefined) {
          if (explicitProfiles !== undefined) {
            throw new HelmxError(
              'kit_asset_owned_by_other',
              `profile '${upstream.id}' is already owned by companion kit '${otherOwner}'`,
              409,
              { skillId: input.id, profileId: upstream.id, ownerSkillId: otherOwner },
            )
          }
          continue
        }
        if (localProfile === undefined) {
          if (explicitProfiles !== undefined) {
            throw new HelmxError(
              'kit_asset_not_installed',
              `profile '${upstream.id}' does not exist locally yet; create it before recording baseline`,
              409,
              { skillId: input.id, profileId: upstream.id },
            )
          }
          // Preserve deleted_locally baseline so future updates never resurrect a user-deleted profile.
          if (prevKit?.profiles[upstream.id] !== undefined) {
            nextProfiles[upstream.id] = prevKit.profiles[upstream.id]!
          }
          continue
        }
        if (localProfile.managedByPlugin !== undefined) {
          if (explicitProfiles !== undefined) {
            throw new HelmxError(
              'profile_managed_by_plugin',
              `profile '${upstream.id}' is managed by '${localProfile.managedByPlugin}' and cannot be claimed by a kit`,
              403,
              { skillId: input.id, profileId: upstream.id, managedByPlugin: localProfile.managedByPlugin },
            )
          }
          continue
        }
        nextProfiles[upstream.id] = {
          baseDigest: upstream.digest,
          base: upstream.snapshot,
          ...(upstream.modelPreset !== undefined ? { baseModelPreset: upstream.modelPreset } : {}),
        }
      }

      const nextTemplates: Record<string, SyncedKitTemplateRecord> = {}
      for (const upstream of bundle.templates) {
        const otherOwner = templateOwnerById.get(upstream.id)
        const selected = explicitTemplates === undefined || explicitTemplates.has(upstream.id)
        const localTemplate = localTemplateById.get(upstream.id)

        if (!selected) {
          if (prevKit?.templates[upstream.id] !== undefined) {
            nextTemplates[upstream.id] = prevKit.templates[upstream.id]!
          }
          continue
        }
        if (otherOwner !== undefined) {
          if (explicitTemplates !== undefined) {
            throw new HelmxError(
              'kit_asset_owned_by_other',
              `template '${upstream.id}' is already owned by companion kit '${otherOwner}'`,
              409,
              { skillId: input.id, templateId: upstream.id, ownerSkillId: otherOwner },
            )
          }
          continue
        }
        if (localTemplate === undefined) {
          if (explicitTemplates !== undefined) {
            throw new HelmxError(
              'kit_asset_not_installed',
              `template '${upstream.id}' does not exist locally yet; save it before recording baseline`,
              409,
              { skillId: input.id, templateId: upstream.id },
            )
          }
          // Preserve deleted_locally baseline so future updates never resurrect a user-deleted template.
          if (prevKit?.templates[upstream.id] !== undefined) {
            nextTemplates[upstream.id] = prevKit.templates[upstream.id]!
          }
          continue
        }
        nextTemplates[upstream.id] = {
          baseDigest: upstream.digest,
          base: upstream.snapshot,
          ...(upstream.modelPreset !== undefined ? { baseModelPreset: upstream.modelPreset } : {}),
        }
      }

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
      await atomicWriteJson(this.statePath, stateFile)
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

    // ---- Export Profiles (L1 + L1.5 sanitized; L2/L3 strictly excluded) ----
    const manifestProfiles: SkillKitProfileEntry[] = []
    const referencedSkillIds = new Set<string>()
    for (const profileId of profileIds) {
      if (!isValidProfileId(profileId)) {
        throw new HelmxError('validation_error', `illegal profile id: ${profileId}`, 400, { profileId })
      }
      if (profileId === DEFAULT_PROFILE_ID) {
        throw new HelmxError(
          'validation_error',
          `default profile '${DEFAULT_PROFILE_ID}' cannot be exported into a companion kit`,
          400,
          { profileId },
        )
      }
      const profile = await this.deps.profiles.get(profileId)
      if (profile === undefined) {
        throw new HelmxError('not_found', `profile not found: ${profileId}`, 404, { profileId })
      }
      let system = ''
      try {
        system = await this.deps.profiles.getSystem(profileId)
      } catch (err) {
        if (!(err instanceof FileNotFoundError)) throw err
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
          const out: Record<string, unknown> = {
            label: starter.label.trim(),
            prompt: normalizeKitText(starter.prompt),
          }
          if (starter.pinToEmpty === false) out['pinToEmpty'] = false
          if (starter.model !== undefined && starter.model !== '') {
            if (parseModelTierRef(starter.model) !== undefined) {
              out['model'] = starter.model
            } else {
              warnings.push(
                `profile '${profileId}' starter '${starter.label}': stripped concrete model '${starter.model}' (use tier/<id> for portable presets)`,
              )
            }
          }
          if (starter.thinkingLevel !== undefined && starter.thinkingLevel !== '') {
            out['thinkingLevel'] = starter.thinkingLevel
          }
          if (
            starter.modelScope !== undefined &&
            (out['model'] !== undefined || out['thinkingLevel'] !== undefined)
          ) {
            out['modelScope'] = starter.modelScope
          }
          return out
        })
      }

      if (profile.model !== undefined && profile.model !== '') {
        if (parseModelTierRef(profile.model) !== undefined) {
          exportedProfile['model'] = profile.model
        } else {
          exportedProfile['modelHint'] = profile.model
          warnings.push(
            `profile '${profileId}': downgraded concrete model '${profile.model}' to read-only modelHint (use tier/<id> for portable presets)`,
          )
        }
      }
      if (profile.thinkingLevel !== undefined && profile.thinkingLevel !== '') {
        exportedProfile['thinkingLevel'] = profile.thinkingLevel
      }

      const relDir = `helmx/profiles/${profileId}`
      files[`${relDir}/profile.json`] = `${JSON.stringify(exportedProfile, null, 2)}\n`
      files[`${relDir}/SYSTEM.md`] = normalizeKitText(system)
      manifestProfiles.push({ id: profileId, path: relDir })
    }

    // ---- Export Global Prompt Templates (L1 + L1.5 sanitized) ----
    let manifestTemplatesPath: string | undefined
    if (templateIds.length > 0) {
      const allTemplates = await this.deps.templates.list()
      const templateById = new Map(allTemplates.map((t) => [t.id, t]))
      const exportedTemplates: Array<Record<string, unknown>> = []
      for (const templateId of templateIds) {
        const tpl = templateById.get(templateId)
        if (tpl === undefined) {
          throw new HelmxError('not_found', `template not found: ${templateId}`, 404, { templateId })
        }
        const out: Record<string, unknown> = {
          id: tpl.id,
          label: tpl.label.trim(),
          prompt: normalizeKitText(tpl.prompt),
        }
        if (tpl.model !== undefined && tpl.model !== '') {
          if (parseModelTierRef(tpl.model) !== undefined) {
            out['model'] = tpl.model
          } else {
            out['modelHint'] = tpl.model
            warnings.push(
              `template '${templateId}': downgraded concrete model '${tpl.model}' to read-only modelHint (use tier/<id> for portable presets)`,
            )
          }
        }
        if (tpl.thinkingLevel !== undefined && tpl.thinkingLevel !== '') {
          out['thinkingLevel'] = tpl.thinkingLevel
        }
        if (tpl.modelScope !== undefined && (out['model'] !== undefined || out['thinkingLevel'] !== undefined)) {
          out['modelScope'] = tpl.modelScope
        }
        exportedTemplates.push(out)
      }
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
        const managedRecord = this.deps.getManagedPluginRecord?.(pluginId)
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
        const buildProvider = this.deps.getBuildProvider?.() as StandaloneBundleCapableBuildProvider | undefined
        if (typeof buildProvider?.buildPluginStandaloneBundle !== 'function') {
          throw new HelmxError(
            'unsupported_plugin_bundle',
            `Current kernel buildProvider does not implement buildPluginStandaloneBundle (cannot export plugin '${pluginId}' in bundle mode)`,
            501,
            { pluginId },
          )
        }

        const stagingRoot = join(this.deps.dataDir, '.staging', `kit-export-${randomUUID()}`)
        stagingRootsToClean.push(stagingRoot)
        const stagingPluginDir = join(stagingRoot, pluginId)
        await mkdir(stagingRoot, { recursive: true })

        const bundleResult = await buildProvider.buildPluginStandaloneBundle({
          pluginDir: sourceDir,
          outDir: stagingPluginDir,
          pluginId,
          emitGzip: false,
        })

        if (this.deps.doctorPluginDir !== undefined) {
          const report = await this.deps.doctorPluginDir(stagingPluginDir)
          if (!report.ok) {
            const first = report.checks.find((c) => c.error !== undefined)
            throw new HelmxError(
              'plugin_bundle_doctor_failed',
              `Standalone bundle 4-stage doctor failed for plugin '${pluginId}' (${first ? `${first.label}: ${first.error!.message}` : 'check failed'})`,
              422,
              { pluginId, report },
            )
          }
        }

        if (bundleResult.sizeWarning !== undefined && bundleResult.sizeWarning.trim() !== '') {
          warnings.push(bundleResult.sizeWarning)
        }

        const bundleFiles = collectExportablePluginFiles(stagingPluginDir, relTarget, {
          excludeDirs: new Set(['node_modules', '.git', '__pycache__']),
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
      if (this.deps.stash.containsSecret(key) || this.deps.stash.containsSecret(sortedFiles[key]!)) {
        secretHitPaths.push(this.deps.stash.redact(key))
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
      path: this.deps.stash.redact(finding.path),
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
    if (this.deps.resolvePluginSourceDir !== undefined) {
      return this.deps.resolvePluginSourceDir(pluginId)
    }
    const fallback = join(this.deps.dataDir, 'installed-plugins', pluginId)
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
