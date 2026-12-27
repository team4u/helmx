/** Companion Skill Kit (`helmx/kit.json`) contracts, baseline sync DTOs, and browser-safe validators. */
import {
  HelmxError, SCHEMA_PRIMITIVES, SKILL_ID_PATTERN, TEMPLATE_ID_PATTERN, assertSafeSkillRelativePath,
  isAbsoluteTargetPath, isReservedPluginNamespace, s,
  type Infer, type ProfileStarterPrompt, type PromptModelScope,
} from '@helmx/protocol'

import {
  SKILL_KIT_ASSET_STATUSES, SKILL_KIT_PLUGIN_STATUSES, SKILL_KIT_STATUSES, SKILL_KIT_SOURCES,
  type SkillKitStatus, type SkillKitAssetStatus, type SkillKitPluginStatus,
} from './status-values.js'

export { SKILL_KIT_MANIFEST_PATH, type SkillKitStatus, type SkillKitAssetStatus, type SkillKitPluginStatus } from './status-values.js'
export const SKILL_KIT_SCHEMA_VERSION = 1 as const
export const SKILL_KIT_DIR_PREFIX = 'helmx/' as const
export const SKILL_KIT_EXPORT_MAX_BYTES = 4 * 1024 * 1024
export const SKILL_KIT_PLUGIN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
export const SKILL_KIT_PLUGIN_MODES = ['bundle', 'source', 'reference'] as const
export type SkillKitPluginExportMode = (typeof SKILL_KIT_PLUGIN_MODES)[number]

export const SKILL_KITS_PLUGIN_ID = 'builtin:skill-kits' as const
export const SKILL_KITS_SKILL_ID = 'skill-kits' as const

export const SKILL_KIT_FORBIDDEN_PROFILE_FIELDS = ['nodeId', 'cwd', 'resources', 'managedByPlugin', 'system'] as const

export type SkillKitPluginEntry =
  | { id: string; source: string; path?: never }
  | { id: string; path: string; source?: never }

export interface SkillKitProfileEntry {
  id: string
  path: string
}

export interface SkillKitManifest {
  schemaVersion: typeof SKILL_KIT_SCHEMA_VERSION
  version?: string
  plugins?: SkillKitPluginEntry[]
  profiles?: SkillKitProfileEntry[]
  templates?: string
}

export interface PortableProfileModelPreset {
  model?: string
  thinkingLevel?: string
}

export interface PortableProfileSnapshot {
  id: string
  name?: string
  system: string
  tags?: string[]
  skills?: string[]
  starters?: ProfileStarterPrompt[]
  restrictToCwd?: boolean
}

export interface PortableTemplateModelPreset {
  model?: string
  thinkingLevel?: string
  modelScope?: PromptModelScope
}

export interface PortableTemplateSnapshot {
  id: string
  label: string
  prompt: string
  autoSend?: boolean
}

interface SyncedKitAssetRecord<TSnapshot, TPreset> {
  baseDigest: string
  base: TSnapshot
  baseModelPreset?: TPreset
}

export interface SyncedKitProfileRecord extends SyncedKitAssetRecord<PortableProfileSnapshot, PortableProfileModelPreset> {}
export interface SyncedKitTemplateRecord extends SyncedKitAssetRecord<PortableTemplateSnapshot, PortableTemplateModelPreset> {}

export interface SyncedKitPluginRecord {
  approvedSourceKey: string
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

interface SkillKitAssetStatusItemBase<TSnapshot, TPreset> {
  id: string
  status: SkillKitAssetStatus
  ownerSkillId?: string
  upstream?: TSnapshot
  base?: TSnapshot
  local?: TSnapshot
  upstreamModelPreset?: TPreset
  baseModelPreset?: TPreset
  localModelPreset?: TPreset
  modelPresetSyncable?: boolean
  modelHint?: string
  missingTier?: string
}

export interface SkillKitProfileStatusItem extends SkillKitAssetStatusItemBase<PortableProfileSnapshot, PortableProfileModelPreset> {
  managedByPlugin?: string
}

export interface SkillKitTemplateStatusItem extends SkillKitAssetStatusItemBase<PortableTemplateSnapshot, PortableTemplateModelPreset> {}

export interface SkillKitPluginStatusItem {
  id: string
  status: SkillKitPluginStatus
  source?: string
  path?: string
  resolvedPath?: string
  sourceKey: string
  approvedSourceKey?: string
  installedVersion?: string
  enabled?: boolean
  contentChanged?: boolean
  diagnostic?: string
}

export interface SkillKitStatusSummary {
  skillId: string
  source?: (typeof SKILL_KIT_SOURCES)[number]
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

const skillId = s.string({ pattern: SKILL_ID_PATTERN })
const { safePositiveInt, nodeIdString, nonEmptyString, nonWhitespaceString, idString } = SCHEMA_PRIMITIVES
const scope = {
  conversationId: s.optional(safePositiveInt),
  nodeId: s.optional(nodeIdString),
  cwd: s.optional(nonEmptyString),
}
const scopeRules = {
  not: { anyOf: [
    { required: ['conversationId', 'nodeId'] },
    { required: ['cwd'], not: { required: ['nodeId'] } },
  ] },
}
const assets = {
  profiles: s.optional(s.array(idString)),
  templates: s.optional(s.array(s.string({ pattern: TEMPLATE_ID_PATTERN }))),
}
export const statusInput = s.object(scope, scopeRules)
const assetStatus = s.object({ id: nonEmptyString, status: s.enum(SKILL_KIT_ASSET_STATUSES) }, { additionalProperties: true })
const pluginStatus = s.object({ id: nonEmptyString, status: s.enum(SKILL_KIT_PLUGIN_STATUSES), sourceKey: s.string() }, { additionalProperties: true })
export const statusOutput = s.object({
  kits: s.array(s.object({
    skillId, source: s.optional(s.enum(SKILL_KIT_SOURCES)), version: s.optional(s.string()), status: s.enum(SKILL_KIT_STATUSES),
    error: s.optional(s.string()), errorCode: s.optional(s.string()), syncedAt: s.optional(s.number()),
    profiles: s.array(assetStatus), templates: s.array(assetStatus), plugins: s.array(pluginStatus),
  })),
})
export const recordInput = s.object({
  id: skillId, ...scope, remove: s.optional(s.boolean()), ...assets,
  plugins: s.optional(s.array(nonEmptyString)),
}, scopeRules)
export const exportInput = s.object({
  skillId,
  name: s.optional(nonWhitespaceString),
  description: s.optional(nonWhitespaceString),
  version: s.optional(nonWhitespaceString),
  ...assets,
  includeReferencedSkills: s.optional(s.boolean()),
  plugins: s.optional(s.array(s.object({
    id: nonEmptyString, mode: s.enum(SKILL_KIT_PLUGIN_MODES), source: s.optional(nonWhitespaceString),
  }, { anyOf: [{ not: { required: ['source'] } }, { properties: { mode: { const: 'reference' } } }] }))),
  allowSuspectedSecrets: s.optional(s.boolean()),
})
export type SkillKitRecordInput = Infer<typeof recordInput>
export type SkillKitExportInput = Infer<typeof exportInput>
export type SkillKitExportPluginInput = NonNullable<SkillKitExportInput['plugins']>[number]

export interface SkillKitRecordResult {
  ok: true
  skillId: string
  removed?: true
  state?: SyncedKitState
}

export interface SkillKitExportResult {
  files: Record<string, string>
  totalBytes: number
  warnings: string[]
}

/** Whether `id` is a valid external plugin identifier (excluding reserved `builtin:` / `core:` namespaces). */
export const isValidExternalPluginId = (id: string): boolean =>
  typeof id === 'string' && id.length > 0 && SKILL_KIT_PLUGIN_ID_PATTERN.test(id) && !isReservedPluginNamespace(id)

/** Validate a relative path declared inside `helmx/kit.json` (must stay strictly inside `helmx/`). */
export function assertSafeKitRelativePath(rawPath: unknown, label = 'path'): string {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    throw new HelmxError('kit_manifest_invalid', `kit manifest ${label} must be a non-empty string`, 400, { label, path: String(rawPath) })
  }
  let safe: string
  try {
    safe = assertSafeSkillRelativePath(rawPath)
  } catch (err) {
    throw new HelmxError('kit_manifest_invalid', `kit manifest ${label} is unsafe: ${err instanceof Error ? err.message : String(err)}`, 400, { label, path: rawPath })
  }
  if (!safe.startsWith(SKILL_KIT_DIR_PREFIX) || safe.length <= SKILL_KIT_DIR_PREFIX.length) {
    throw new HelmxError('kit_manifest_invalid', `kit manifest ${label} must stay inside '${SKILL_KIT_DIR_PREFIX}': ${safe}`, 400, { label, path: safe })
  }
  return safe
}

const isBadSubdir = (sub: string): boolean =>
  sub.length === 0 || sub.startsWith('/') || sub.includes('..') || sub.includes('\\')

function assertRemoteNpmSpec(spec: string, raw: string, errorCode: string): void {
  function fail(detail: string): never {
    throw new HelmxError(errorCode, `invalid npm plugin source (${detail}): ${raw}`, 400, { raw, spec })
  }
  if (spec.length === 0 || !/^\S+$/.test(spec) || /[\x00-\x1f\x7f]/.test(spec)) fail('empty, whitespace, or control character')
  if (spec.startsWith('-')) fail('cannot start with "-"')
  if (isReservedPluginNamespace(spec) || /^(?:builtin|core)%3a/i.test(spec)) fail('cannot use reserved builtin: or core: namespace')
  if (spec.includes('\\') || spec.includes('..')) fail('contains backslash or ".." traversal')
  if (spec.includes('://') || /[a-zA-Z][a-zA-Z0-9+.-]*:/.test(spec) || spec.includes(':')) fail('URL/file/protocol schemes are not allowed')
  if (/^[/._~]/.test(spec)) fail('local paths are not allowed')
  if (spec.startsWith('@')) {
    const slash = spec.indexOf('/')
    if (slash <= 1 || slash === spec.length - 1) fail('expected @scope/name')
    const rest = spec.slice(slash + 1)
    if (rest.includes('/')) fail('unexpected "/" after package name')
    const pkgName = rest.split('@')[0] ?? ''
    if (pkgName.length === 0 || pkgName.startsWith('.') || pkgName.startsWith('_')) fail('invalid scoped package name')
    return
  }
  if (spec.includes('/')) fail('unscoped package name cannot contain "/"')
  if ((spec.split('@')[0] ?? '').length === 0) fail('missing package name')
}

function assertRemoteGitRepo(repo: string, raw: string, errorCode: string): void {
  function fail(detail: string): never {
    throw new HelmxError(errorCode, `invalid git plugin source (${detail}): ${raw}`, 400, { raw, repo })
  }
  if (repo.length === 0) fail('empty repository address')
  if (repo.includes('\\') || repo.includes('\0')) fail('contains backslash or NUL')
  if (/\s/.test(repo)) fail('contains whitespace')
  if (repo.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(repo) || repo.startsWith('\\\\')) fail('local path is not allowed as remote git source')
  if (repo.includes('..')) fail('contains ".." segment')
  if (/^http:\/\//i.test(repo)) fail('plaintext http:// is forbidden; use https://')
  if (/^file:/i.test(repo)) fail('file: protocol is forbidden')
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(repo)) {
    if (!/^https:\/\//i.test(repo)) fail('only https:// is allowed')
    let parsed: URL
    try { parsed = new URL(repo) } catch { fail('unparseable URL') }
    if (parsed.hostname === '' || /^\s+$/.test(parsed.hostname)) fail('missing hostname')
    return
  }
  const scpMatch = /^([a-zA-Z0-9._~-]+@)?([a-zA-Z0-9._~-]+(?::\d+)?):(.+)$/.exec(repo)
  if (scpMatch !== null) {
    if (!scpMatch[3] || scpMatch[3].startsWith('/')) fail('invalid SCP path segment')
    return
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(repo)) fail('unknown protocol')
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._~-]*\/[a-zA-Z0-9._~/:@!$'()*+,;%=-]+$/.test(repo)) {
    fail('expected https URL, SCP user@host:path, or host/path')
  }
}

function findTrailingRefAt(repo: string): number {
  try {
    const pathname = new URL(repo).pathname
    const at = pathname.lastIndexOf('@')
    if (at < 0 || pathname.slice(at + 1).includes('/')) return -1
    const beforePath = repo.lastIndexOf(pathname)
    return beforePath < 0 ? -1 : beforePath + at
  } catch {
    return -1
  }
}

/** Validate a remote plugin source (`npm:<spec>`, `git:<repo>[@<ref>][#<subdir>]`, or HTTPS Git URL). */
export function assertRemotePluginSource(raw: unknown, errorCode = 'kit_manifest_invalid'): string {
  function fail(msg: string, details: Record<string, unknown> = { raw }): never {
    throw new HelmxError(errorCode, msg, 400, details)
  }
  if (typeof raw !== 'string' || raw.trim().length === 0) fail('remote plugin source must be a non-empty string', { raw: String(raw) })
  const src = raw as string
  if (src !== src.trim()) fail(`remote plugin source cannot have leading or trailing whitespace: ${src}`)
  if (isReservedPluginNamespace(src) || /^(?:builtin|core)%3a/i.test(src)) fail(`remote plugin source cannot use reserved builtin: or core: namespace: ${src}`)
  if (src.startsWith('file://')) fail(`file:// plugin source is forbidden in companion kits: ${src}`)
  if (isAbsoluteTargetPath(src) || src.startsWith('./') || src.startsWith('../')) {
    fail(`local path cannot be used as remote plugin source (use 'path' under helmx/plugins/ instead): ${src}`)
  }
  if (src.startsWith('npm:')) {
    assertRemoteNpmSpec(src.slice(4), src, errorCode)
    return src
  }
  if (src.startsWith('git+')) fail(`git+ URL scheme is unsupported (use git:<repo> or https://): ${src}`)
  if (src.startsWith('git:')) {
    const rest = src.slice(4)
    const hashIdx = rest.indexOf('#')
    let head = hashIdx >= 0 ? rest.slice(0, hashIdx) : rest
    if (hashIdx >= 0) {
      const sub = rest.slice(hashIdx + 1)
      if (sub.includes('#') || isBadSubdir(sub)) fail(`invalid git source subdirectory: ${src}`)
    }
    const firstColon = head.indexOf(':')
    const atIdx = head.lastIndexOf('@')
    if (atIdx > 0 && (firstColon < 0 || atIdx > firstColon)) {
      const ref = head.slice(atIdx + 1)
      head = head.slice(0, atIdx)
      if (ref.length === 0 || ref.includes('#')) fail(`invalid git source ref: ${src}`)
    }
    assertRemoteGitRepo(head, src, errorCode)
    return src
  }
  if (/^https:\/\//i.test(src)) {
    const hashIdx = src.indexOf('#')
    let repo = hashIdx >= 0 ? src.slice(0, hashIdx) : src
    let ref: string | undefined
    if (hashIdx >= 0) {
      const fragment = src.slice(hashIdx + 1)
      const parts = fragment.split('#')
      if (parts.length > 2) fail(`git URL has too many '#' fragments: ${src}`)
      let sub: string | undefined
      if (parts.length === 2) {
        if (parts[0]!.length === 0) fail(`git URL ref is empty: ${src}`)
        ;[ref, sub] = parts
      } else if (fragment.includes('/')) {
        sub = fragment
      } else {
        ref = fragment
      }
      if (sub !== undefined && isBadSubdir(sub)) fail(`invalid git URL subdirectory: ${src}`)
    }
    const atOutsideUser = findTrailingRefAt(repo)
    if (atOutsideUser >= 0) {
      if (ref !== undefined) fail(`git URL cannot specify both '#ref' and '@ref': ${src}`)
      const trailingRef = repo.slice(atOutsideUser + 1)
      repo = repo.slice(0, atOutsideUser)
      if (trailingRef.length === 0 || trailingRef.includes('/')) fail(`invalid trailing @ref in git URL: ${src}`)
    }
    assertRemoteGitRepo(repo, src, errorCode)
    return src
  }
  fail(`unsupported remote plugin source (expected npm:<spec>, git:<repo>[@<ref>], or https:// Git URL): ${src}`)
}
