/**
 * Companion Skill Kit (`helmx/kit.json`) contracts, baseline sync DTOs, and pure boundary validators.
 *
 * Browser-safe (`@helmx/protocol/browser` + `@helmx/protocol`): zero `node:*`, zero `@earendil-works/pi-*`,
 * and zero `typebox` dependencies so Web, CLI, and Kernel share one single source of truth.
 */
import type { ProfileStarterPrompt, PromptModelScope } from './assets.js'
import { HelmxError } from './error.js'
import { isReservedPluginNamespace } from './namespace.js'
import { assertSafeSkillRelativePath } from './skill-contract.js'
import { isAbsoluteTargetPath } from './target-path.js'

/** Current schema version for `helmx/kit.json` and `<dataDir>/kits-state.json`. */
export const SKILL_KIT_SCHEMA_VERSION = 1 as const

/** Relative path of the companion kit manifest inside a skill bundle. */
export const SKILL_KIT_MANIFEST_PATH = 'helmx/kit.json' as const

/** Required relative path prefix for all companion assets declared in `helmx/kit.json`. */
export const SKILL_KIT_DIR_PREFIX = 'helmx/' as const

/** Hard UTF-8 total payload cap for a single `builtin:skill-kits.export` response (4 MiB). */
export const SKILL_KIT_EXPORT_MAX_BYTES = 4 * 1024 * 1024

/** Allowed external plugin identifier pattern (aligned with `PluginPackageManager` / standalone-bundle: alphanumeric start, `[A-Za-z0-9_-]`, max 128 chars, no `:` colons; also excludes reserved `builtin:` / `core:` namespaces). */
export const SKILL_KIT_PLUGIN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/

/** Supported plugin export modes for `builtin:skill-kits.export`. */
export const SKILL_KIT_PLUGIN_MODES = ['bundle', 'source', 'reference'] as const
export type SkillKitPluginExportMode = (typeof SKILL_KIT_PLUGIN_MODES)[number]

// ---------------------------------------------------------------------------
// `builtin:skill-kits` plugin identity (the only owner of companion kit policy)
// ---------------------------------------------------------------------------

/** Built-in plugin that owns companion kit reconciliation, baseline ledger writes, and sanitized export. */
export const SKILL_KITS_PLUGIN_ID = 'builtin:skill-kits' as const

/** Managed skill (`helmx/kit.json` sync & export SOP) bootstrapped by the plugin; disappears with it. */
export const SKILL_KITS_SKILL_ID = 'skill-kits' as const

/** Action IDs exposed by `builtin:skill-kits` (HTTP `POST /api/actions/:pluginId/:actionId`, CLI, `run_action`). */
export const SKILL_KITS_ACTION_STATUS = 'status' as const
export const SKILL_KITS_ACTION_RECORD = 'record' as const
export const SKILL_KITS_ACTION_EXPORT = 'export' as const

/**
 * Top-level CLI command paths declared via action `cli.command` metadata (dynamic commands; vanish on plugin
 * disable). Dynamic plugin commands may never nest under a core command group (the CLI rejects `skills kits`
 * as shadowing `helmx skills *`), so the plugin owns the dedicated `helmx skill-kits` group.
 */
export const SKILL_KITS_CLI_COMMANDS = {
  status: ['skill-kits', 'status'],
  record: ['skill-kits', 'record'],
  export: ['skill-kits', 'export'],
} as const

/**
 * Skill discovery scope shared by kit status / record: without `nodeId` the Hub catalog is scanned;
 * with `nodeId` (and optional workspace `cwd`) the merged node catalog applies (`cwd` requires `nodeId`).
 */
export interface KitSyncScope {
  nodeId?: string
  cwd?: string
}

/** Top-level aggregated status for a discovered companion skill kit. */
export const SKILL_KIT_STATUSES = ['uninstalled', 'outdated', 'up_to_date', 'invalid_manifest'] as const
export type SkillKitStatus = (typeof SKILL_KIT_STATUSES)[number]

/** Per-asset reconciliation status (profiles and global prompt templates). */
export const SKILL_KIT_ASSET_STATUSES = [
  'uninstalled',
  'unmanaged_collision',
  'deleted_locally',
  'up_to_date',
  'local_ahead',
  'clean_update',
  'conflict',
  'owned_by_other_kit',
] as const
export type SkillKitAssetStatus = (typeof SKILL_KIT_ASSET_STATUSES)[number]

/** Per-plugin reconciliation status for a companion skill kit. */
export const SKILL_KIT_PLUGIN_STATUSES = [
  'missing',
  'source_changed',
  'installed',
  'remote_plugin_path_unsupported',
] as const
export type SkillKitPluginStatus = (typeof SKILL_KIT_PLUGIN_STATUSES)[number]

/** Host-bound or file-carried Profile fields strictly forbidden inside companion `profile.json`. */
export const SKILL_KIT_FORBIDDEN_PROFILE_FIELDS = [
  'nodeId',
  'cwd',
  'managedByPlugin',
  'system',
] as const

// ---------------------------------------------------------------------------
// Manifest contracts (`helmx/kit.json`)
// ---------------------------------------------------------------------------

export type SkillKitPluginEntry =
  | {
      /** External plugin ID (matches `SKILL_KIT_PLUGIN_ID_PATTERN`; forbids `builtin:` / `core:`). */
      id: string
      /** Remote package source (`npm:<spec>`, `git:<repo>[@<ref>][#<subdir>]`, or HTTPS Git URL). */
      source: string
      path?: never
    }
  | {
      /** External plugin ID (matches `SKILL_KIT_PLUGIN_ID_PATTERN`; forbids `builtin:` / `core:`). */
      id: string
      /** Relative directory path inside `helmx/`, e.g. `'helmx/plugins/review-panel'`. */
      path: string
      source?: never
    }

export interface SkillKitProfileEntry {
  /** Valid Profile ID (`isValidProfileId`, never `'assistant'`). */
  id: string
  /** Relative directory path inside `helmx/`, e.g. `'helmx/profiles/code-reviewer'`. */
  path: string
}

export interface SkillKitManifest {
  schemaVersion: typeof SKILL_KIT_SCHEMA_VERSION
  /** Optional human-readable version hint (sync watermarks always use canonical content digests). */
  version?: string
  plugins?: SkillKitPluginEntry[]
  profiles?: SkillKitProfileEntry[]
  /** Relative file path inside `helmx/`, e.g. `'helmx/templates/templates.json'`. */
  templates?: string
}

// ---------------------------------------------------------------------------
// Portable asset snapshots & persisted baseline ledger (`kits-state.json`)
// ---------------------------------------------------------------------------

/** L1.5 semantic model preset for a Profile (`tier/*` model ref and/or thinking level). */
export interface PortableProfileModelPreset {
  model?: string
  thinkingLevel?: string
}

/** L1 portable definition of a Profile participating in canonical digest comparison & 3-way merge. */
export interface PortableProfileSnapshot {
  id: string
  name?: string
  system: string
  tags?: string[]
  skills?: string[]
  starters?: ProfileStarterPrompt[]
  restrictToCwd?: boolean
}

/** L1.5 semantic model preset for a global PromptTemplate. */
export interface PortableTemplateModelPreset {
  model?: string
  thinkingLevel?: string
  modelScope?: PromptModelScope
}

/** L1 portable definition of a PromptTemplate participating in canonical digest comparison & 3-way merge. */
export interface PortableTemplateSnapshot {
  id: string
  label: string
  prompt: string
}

export interface SyncedKitProfileRecord {
  baseDigest: string
  base: PortableProfileSnapshot
  baseModelPreset?: PortableProfileModelPreset
}

export interface SyncedKitTemplateRecord {
  baseDigest: string
  base: PortableTemplateSnapshot
  baseModelPreset?: PortableTemplateModelPreset
}

export interface SyncedKitPluginRecord {
  /** Approved source fingerprint (`source:<raw>` or `path:<relPath>`). */
  approvedSourceKey: string
  /** Optional content digest of an embedded `path` plugin directory at last recorded sync. */
  embeddedDigest?: string
}

export interface SyncedKitState {
  skillId: string
  syncedAt: number
  profiles: Record<string, SyncedKitProfileRecord>
  templates: Record<string, SyncedKitTemplateRecord>
  plugins: Record<string, SyncedKitPluginRecord>
}

export interface KitsStateFile {
  schemaVersion: typeof SKILL_KIT_SCHEMA_VERSION
  kits: Record<string, SyncedKitState>
}

// ---------------------------------------------------------------------------
// API request/response DTOs (`builtin:skill-kits.status` / `.record` / `.export`)
// ---------------------------------------------------------------------------

export interface SkillKitProfileStatusItem {
  id: string
  status: SkillKitAssetStatus
  /** Owning kit skillId when `status === 'owned_by_other_kit'`. */
  ownerSkillId?: string
  /** Existing managing plugin ID when `status === 'unmanaged_collision'` hits a plugin-managed Profile. */
  managedByPlugin?: string
  /** Upstream portable L1 snapshot from the kit. */
  upstream?: PortableProfileSnapshot
  /** Last synchronized baseline snapshot (provided on `conflict`). */
  base?: PortableProfileSnapshot
  /** Current local portable snapshot (provided on `conflict`, `unmanaged_collision`, `local_ahead`). */
  local?: PortableProfileSnapshot
  /** Upstream L1.5 semantic model preset (when declared). */
  upstreamModelPreset?: PortableProfileModelPreset
  /** Last synchronized L1.5 baseline model preset (when recorded). */
  baseModelPreset?: PortableProfileModelPreset
  /** Current local model preset / concrete model binding. */
  localModelPreset?: PortableProfileModelPreset
  /** True iff local preset still matches `baseModelPreset` (or uninstalled) and target tier is available. */
  modelPresetSyncable?: boolean
  /** Read-only informational model hint stripped from concrete provider/model during export. */
  modelHint?: string
  /** Tier ID missing or disabled on this Hub when upstream requests `tier/<id>`. */
  missingTier?: string
}

export interface SkillKitTemplateStatusItem {
  id: string
  status: SkillKitAssetStatus
  /** Owning kit skillId when `status === 'owned_by_other_kit'`. */
  ownerSkillId?: string
  /** Upstream portable L1 snapshot from the kit. */
  upstream?: PortableTemplateSnapshot
  /** Last synchronized baseline snapshot (provided on `conflict`). */
  base?: PortableTemplateSnapshot
  /** Current local portable snapshot (provided on `conflict`, `unmanaged_collision`, `local_ahead`). */
  local?: PortableTemplateSnapshot
  /** Upstream L1.5 semantic model preset (when declared). */
  upstreamModelPreset?: PortableTemplateModelPreset
  /** Last synchronized L1.5 baseline model preset (when recorded). */
  baseModelPreset?: PortableTemplateModelPreset
  /** Current local model preset / concrete model binding. */
  localModelPreset?: PortableTemplateModelPreset
  /** True iff local preset still matches `baseModelPreset` (or uninstalled) and target tier is available. */
  modelPresetSyncable?: boolean
  /** Read-only informational model hint stripped from concrete provider/model during export. */
  modelHint?: string
  /** Tier ID missing or disabled on this Hub when upstream requests `tier/<id>`. */
  missingTier?: string
}

export interface SkillKitPluginStatusItem {
  id: string
  status: SkillKitPluginStatus
  /** Remote package source when declared via `source`. */
  source?: string
  /** Skill-relative embedded plugin directory path when declared via `path`. */
  path?: string
  /** Resolved Hub-local absolute path for local embedded `path` plugins (absent on remote nodes). */
  resolvedPath?: string
  /** Canonical source fingerprint (`source:<raw>` or `path:<relPath>`). */
  sourceKey: string
  /** Previously recorded approved source fingerprint, if any. */
  approvedSourceKey?: string
  /** Installed plugin version on Hub, if installed. */
  installedVersion?: string
  /** Whether the installed plugin is currently enabled on Hub. */
  enabled?: boolean
  /** True when an installed local embedded `path` plugin's directory digest differs from last recorded sync. */
  contentChanged?: boolean
  /** Explicit diagnostic (e.g. why a remote embedded plugin path cannot be installed directly on Hub). */
  diagnostic?: string
}

export interface SkillKitStatusSummary {
  skillId: string
  source?: 'data' | 'agents' | 'node'
  version?: string
  status: SkillKitStatus
  error?: string
  errorCode?: string
  syncedAt?: number
  profiles: SkillKitProfileStatusItem[]
  templates: SkillKitTemplateStatusItem[]
  plugins: SkillKitPluginStatusItem[]
}

export interface SkillKitsStatusResponse {
  kits: SkillKitStatusSummary[]
}

export interface SkillKitRecordInput {
  id: string
  nodeId?: string
  cwd?: string
  remove?: boolean
  profiles?: string[]
  templates?: string[]
  plugins?: string[]
}

export interface SkillKitRecordResult {
  ok: true
  skillId: string
  removed?: true
  state?: SyncedKitState
}

export interface SkillKitExportPluginInput {
  id: string
  mode: SkillKitPluginExportMode
  source?: string
}

export interface SkillKitExportInput {
  skillId: string
  name?: string
  description?: string
  version?: string
  profiles?: string[]
  includeReferencedSkills?: boolean
  templates?: string[]
  plugins?: SkillKitExportPluginInput[]
  allowSuspectedSecrets?: boolean
}

export interface SkillKitExportResult {
  files: Record<string, string>
  totalBytes: number
  warnings: string[]
}

// ---------------------------------------------------------------------------
// Pure boundary validators (shared by Kernel, CLI, and tests)
// ---------------------------------------------------------------------------

/** Whether `id` is a valid external plugin identifier (excluding reserved `builtin:` / `core:` namespaces). */
export function isValidExternalPluginId(id: string): boolean {
  return typeof id === 'string' && id.length > 0 && SKILL_KIT_PLUGIN_ID_PATTERN.test(id) && !isReservedPluginNamespace(id)
}

/**
 * Validate a relative path declared inside `helmx/kit.json`:
 * must pass `assertSafeSkillRelativePath` and stay strictly inside the `helmx/` subtree.
 */
export function assertSafeKitRelativePath(rawPath: unknown, label = 'path'): string {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    throw new HelmxError('kit_manifest_invalid', `kit manifest ${label} must be a non-empty string`, 400, {
      label,
      path: String(rawPath),
    })
  }
  let safe: string
  try {
    safe = assertSafeSkillRelativePath(rawPath)
  } catch (err) {
    throw new HelmxError(
      'kit_manifest_invalid',
      `kit manifest ${label} is unsafe: ${err instanceof Error ? err.message : String(err)}`,
      400,
      { label, path: rawPath },
    )
  }
  if (!safe.startsWith(SKILL_KIT_DIR_PREFIX) || safe.length <= SKILL_KIT_DIR_PREFIX.length) {
    throw new HelmxError(
      'kit_manifest_invalid',
      `kit manifest ${label} must stay inside '${SKILL_KIT_DIR_PREFIX}': ${safe}`,
      400,
      { label, path: safe },
    )
  }
  return safe
}

function assertRemoteNpmSpec(spec: string, raw: string, errorCode: string): void {
  const fail = (detail: string): HelmxError =>
    new HelmxError(errorCode, `invalid npm plugin source (${detail}): ${raw}`, 400, { raw, spec })
  if (spec.length === 0 || !/^\S+$/.test(spec) || /[\x00-\x1f\x7f]/.test(spec)) {
    throw fail('empty, whitespace, or control character')
  }
  if (spec.startsWith('-')) throw fail('cannot start with "-"')
  if (isReservedPluginNamespace(spec) || /^(?:builtin|core)%3a/i.test(spec)) {
    throw fail('cannot use reserved builtin: or core: namespace')
  }
  if (spec.includes('\\') || spec.includes('..')) throw fail('contains backslash or ".." traversal')
  if (spec.includes('://') || /[a-zA-Z][a-zA-Z0-9+.-]*:/.test(spec) || spec.includes(':')) {
    throw fail('URL/file/protocol schemes are not allowed')
  }
  if (spec.startsWith('/') || spec.startsWith('.') || spec.startsWith('_') || spec.startsWith('~')) {
    throw fail('local paths are not allowed')
  }
  if (spec.startsWith('@')) {
    const slash = spec.indexOf('/')
    if (slash <= 1 || slash === spec.length - 1) throw fail('expected @scope/name')
    const rest = spec.slice(slash + 1)
    if (rest.includes('/')) throw fail('unexpected "/" after package name')
    const pkgName = rest.split('@')[0] ?? ''
    if (pkgName.length === 0 || pkgName.startsWith('.') || pkgName.startsWith('_')) {
      throw fail('invalid scoped package name')
    }
    return
  }
  if (spec.includes('/')) throw fail('unscoped package name cannot contain "/"')
  const pkgName = spec.split('@')[0] ?? ''
  if (pkgName.length === 0) throw fail('missing package name')
}

function assertRemoteGitRepo(repo: string, raw: string, errorCode: string): void {
  const fail = (detail: string): HelmxError =>
    new HelmxError(errorCode, `invalid git plugin source (${detail}): ${raw}`, 400, { raw, repo })
  if (repo.length === 0) throw fail('empty repository address')
  if (repo.includes('\\') || repo.includes('\0')) throw fail('contains backslash or NUL')
  if (/\s/.test(repo)) throw fail('contains whitespace')
  if (repo.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(repo) || repo.startsWith('\\\\')) {
    throw fail('local path is not allowed as remote git source')
  }
  if (repo.includes('..')) throw fail('contains ".." segment')
  if (/^http:\/\//i.test(repo)) throw fail('plaintext http:// is forbidden; use https://')
  if (/^file:/i.test(repo)) throw fail('file: protocol is forbidden')
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(repo)) {
    if (!/^https:\/\//i.test(repo)) throw fail('only https:// is allowed')
    let parsed: URL
    try {
      parsed = new URL(repo)
    } catch {
      throw fail('unparseable URL')
    }
    if (parsed.hostname === '' || /^\s+$/.test(parsed.hostname)) throw fail('missing hostname')
    return
  }
  const scpMatch = /^([a-zA-Z0-9._~-]+@)?([a-zA-Z0-9._~-]+(?::\d+)?):(.+)$/.exec(repo)
  if (scpMatch !== null) {
    if (scpMatch[3] === undefined || scpMatch[3].length === 0 || scpMatch[3].startsWith('/')) {
      throw fail('invalid SCP path segment')
    }
    return
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(repo)) throw fail('unknown protocol')
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._~-]*\/[a-zA-Z0-9._~/:@!$'()*+,;%=-]+$/.test(repo)) {
    throw fail('expected https URL, SCP user@host:path, or host/path')
  }
}

function findTrailingRefAt(repo: string): number {
  try {
    const url = new URL(repo)
    const pathname = url.pathname
    const at = pathname.lastIndexOf('@')
    if (at < 0) return -1
    const tail = pathname.slice(at + 1)
    if (tail.includes('/')) return -1
    const beforePath = repo.lastIndexOf(pathname)
    if (beforePath < 0) return -1
    return beforePath + at
  } catch {
    return -1
  }
}

/**
 * Validate a remote plugin source string (`npm:<spec>`, `git:<repo>[@<ref>][#<subdir>]`, or HTTPS Git URL).
 * Strictly rejects local paths, `file://`, `http://`, `git+`, and reserved `builtin:` / `core:` namespaces.
 */
export function assertRemotePluginSource(
  raw: unknown,
  errorCode: string = 'kit_manifest_invalid',
): string {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new HelmxError(errorCode, 'remote plugin source must be a non-empty string', 400, { raw: String(raw) })
  }
  if (raw !== raw.trim()) {
    throw new HelmxError(errorCode, `remote plugin source cannot have leading or trailing whitespace: ${raw}`, 400, { raw })
  }
  if (isReservedPluginNamespace(raw) || /^(?:builtin|core)%3a/i.test(raw)) {
    throw new HelmxError(errorCode, `remote plugin source cannot use reserved builtin: or core: namespace: ${raw}`, 400, { raw })
  }
  if (raw.startsWith('file://')) {
    throw new HelmxError(errorCode, `file:// plugin source is forbidden in companion kits: ${raw}`, 400, { raw })
  }
  if (isAbsoluteTargetPath(raw) || raw.startsWith('./') || raw.startsWith('../')) {
    throw new HelmxError(
      errorCode,
      `local path cannot be used as remote plugin source (use 'path' under helmx/plugins/ instead): ${raw}`,
      400,
      { raw },
    )
  }
  if (raw.startsWith('npm:')) {
    assertRemoteNpmSpec(raw.slice('npm:'.length), raw, errorCode)
    return raw
  }
  if (raw.startsWith('git+')) {
    throw new HelmxError(errorCode, `git+ URL scheme is unsupported (use git:<repo> or https://): ${raw}`, 400, { raw })
  }
  if (raw.startsWith('git:')) {
    const rest = raw.slice('git:'.length)
    const hashIndex = rest.indexOf('#')
    const subdirectory = hashIndex >= 0 ? rest.slice(hashIndex + 1) : undefined
    let head = hashIndex >= 0 ? rest.slice(0, hashIndex) : rest
    if (subdirectory !== undefined) {
      if (
        subdirectory.length === 0 ||
        subdirectory.includes('#') ||
        subdirectory.startsWith('/') ||
        subdirectory.includes('..') ||
        subdirectory.includes('\\')
      ) {
        throw new HelmxError(errorCode, `invalid git source subdirectory: ${raw}`, 400, { raw })
      }
    }
    const firstColon = head.indexOf(':')
    const atIndex = head.lastIndexOf('@')
    if (atIndex > 0 && (firstColon < 0 || atIndex > firstColon)) {
      const ref = head.slice(atIndex + 1)
      head = head.slice(0, atIndex)
      if (ref.length === 0 || ref.includes('#')) {
        throw new HelmxError(errorCode, `invalid git source ref: ${raw}`, 400, { raw })
      }
    }
    assertRemoteGitRepo(head, raw, errorCode)
    return raw
  }
  if (/^https:\/\//i.test(raw)) {
    const hashIndex = raw.indexOf('#')
    let repo = hashIndex >= 0 ? raw.slice(0, hashIndex) : raw
    const fragment = hashIndex >= 0 ? raw.slice(hashIndex + 1) : undefined
    let ref: string | undefined
    if (fragment !== undefined) {
      const parts = fragment.split('#')
      if (parts.length > 2) {
        throw new HelmxError(errorCode, `git URL has too many '#' fragments: ${raw}`, 400, { raw })
      }
      let subdirectory: string | undefined
      if (parts.length === 2) {
        if (parts[0]!.length === 0) {
          throw new HelmxError(errorCode, `git URL ref is empty: ${raw}`, 400, { raw })
        }
        ref = parts[0]!
        subdirectory = parts[1]!
      } else if (fragment.includes('/')) {
        subdirectory = fragment
      } else {
        ref = fragment
      }
      if (
        subdirectory !== undefined &&
        (subdirectory.length === 0 || subdirectory.startsWith('/') || subdirectory.includes('..') || subdirectory.includes('\\'))
      ) {
        throw new HelmxError(errorCode, `invalid git URL subdirectory: ${raw}`, 400, { raw })
      }
    }
    const atOutsideUser = findTrailingRefAt(repo)
    if (atOutsideUser >= 0) {
      if (ref !== undefined) {
        throw new HelmxError(errorCode, `git URL cannot specify both '#ref' and '@ref': ${raw}`, 400, { raw })
      }
      const trailingRef = repo.slice(atOutsideUser + 1)
      repo = repo.slice(0, atOutsideUser)
      if (trailingRef.length === 0 || trailingRef.includes('/')) {
        throw new HelmxError(errorCode, `invalid trailing @ref in git URL: ${raw}`, 400, { raw })
      }
    }
    assertRemoteGitRepo(repo, raw, errorCode)
    return raw
  }
  throw new HelmxError(
    errorCode,
    `unsupported remote plugin source (expected npm:<spec>, git:<repo>[@<ref>], or https:// Git URL): ${raw}`,
    400,
    { raw },
  )
}

/** Boolean predicate for `assertRemotePluginSource`. */
export function isValidRemotePluginSource(raw: string): boolean {
  try {
    assertRemotePluginSource(raw)
    return true
  } catch {
    return false
  }
}
