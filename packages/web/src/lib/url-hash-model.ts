import { pathRulesForShape } from '@helmx/protocol/browser'
import {
  isOpeningCenterDrawer,
  isSameRightStageFrame,
  isSkillsScopeChanged,
  isValidRightTabToken,
  normalizeRightStageFrame,
  normalizeWorkbenchTab,
  shouldPushRightStageFrameHistory,
  type RightStageFrame,
} from './right-stage-model.js'
import { isSameResolvedTarget, isPrototypeParamKey, SCREEN_PARAM_KEY_PATTERN, type ActiveModal, type ResolvedTarget } from './types.js'

export const DEFAULT_SYMMETRIC_BACK_FALLBACK_MS = 120
let symmetricBackFallbackMs = DEFAULT_SYMMETRIC_BACK_FALLBACK_MS

/** Read active symmetric history.back() fallback timeout (120ms in production; overridable in tests). */
export function getSymmetricBackFallbackMs(): number {
  return symmetricBackFallbackMs
}

/** Override symmetric history.back() fallback timeout for tests. */
export function patchSymmetricBackFallbackMs(ms: number): void {
  symmetricBackFallbackMs = ms
}

/** Reset symmetric history.back() fallback timeout to the production default (120ms). */
export function resetSymmetricBackFallbackMs(): void {
  symmetricBackFallbackMs = DEFAULT_SYMMETRIC_BACK_FALLBACK_MS
}

/**
 * The workspace location expressed by the address-bar hash: primary target,
 * ordered unified right-stage stack (`right=`), and top-level modal.
 * This module has zero React/DOM dependencies and only does pure encode /
 * decode / compare functions; the syntax contract lives in test/url-hash.test.ts.
 * Parse defaults (empty hash / invalid path -> profile center) stay unchanged;
 * "entries without an explicit primary target" are upgraded to a conversation
 * space target by the product layer (HelmxStoreProvider landing); this module
 * keeps that policy out.
 *
 * Path tree (hierarchical routing: sub-items are always path segments, never
 * query parameters):
 * - `c/<id>`                                                     conversation
 * - `a/<profileId>`                                              agent standby page
 * - `overview`                                                   conversation overview (may carry sp.* filter params)
 * - `views/<pluginId>/<screenId>`                                plugin full-screen view
 * - `settings/profiles[/<profileId>|/templates[/<templateId>]]`  profile center (templates is the reserved segment = global templates tab)
 * - `settings/models[/<providerId>|/defaults|/<providerId>/defaults]` model center (defaults is the reserved segment = global-default tab)
 * - `settings/skills[/<skillId>]`                                skill center (may carry node=<nodeId> param)
 * - `settings/nodes[/<nodeId>]`                                  node center
 * - `settings/plugins[/<pluginId>|/core[/<coreOwner>[/<coreAction>]]]` plugin center (core is the reserved segment = kernel core capabilities tab)
 */
export interface WorkspaceLocationState {
  primaryTarget: ResolvedTarget
  target?: ResolvedTarget
  rightFrame: RightStageFrame | null
  activeModal: ActiveModal
}

/** Modals persisted into the URL (command-palette, shortcuts and hub-changelog are transient, excluded). */
type PersistedModal = Exclude<ActiveModal, null | { kind: 'command-palette' } | { kind: 'shortcuts' } | { kind: 'hub-changelog' }>

/**
 * Default primary screen: the agent profile center (conversation-free, usable
 * with zero or all conversations deleted; serializes to
 * `#/settings/profiles`; the historical conversation:1 default was removed
 * with the root-conversation redesign). The parse-layer default is unchanged;
 * a landing entry with "no explicit primary target and no overlay" is upgraded
 * by HelmxStoreProvider to the conversation-space default via replace once
 * data is ready (see the landing effect).
 */
const DEFAULT_PRIMARY: ResolvedTarget = { kind: 'profiles' }

const MODAL_KIND_TO_KEY = {
  'artifact-preview': 'artifact',
  'workspace-file': 'file',
  'skill-preview': 'skill',
} as const

const MODAL_KEY_TO_KIND = {
  artifact: 'artifact-preview',
  file: 'workspace-file',
  skill: 'skill-preview',
} as const

/** Path segments keep only colons readable; slashes inside a segment must be encoded so they never confuse target separators. */
const encodeSegment = (value: string): string =>
  encodeURIComponent(value).replace(/%3A/gi, ':')

/** Decode one path/param segment; empty strings and invalid percent sequences are defensively invalid (null). */
const decodeSegment = (value: string): string | null => {
  try {
    const decoded = decodeURIComponent(value)
    return decoded === '' ? null : decoded
  } catch {
    return null
  }
}

/** Accept decimal positive integers only (no spaces, decimals, scientific notation) — never NaN or 0/negative conversation ids. */
const parsePositiveInt = (raw: string): number | null => {
  if (!/^\d+$/.test(raw)) return null
  const value = Number(raw)
  return Number.isSafeInteger(value) && value > 0 ? value : null
}

function normalizeHashWorkspacePath(raw: string): string | null {
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.startsWith('/') || trimmed.includes('\\') || trimmed.includes('\0')) {
    return null
  }
  const normalized = pathRulesForShape('posix').normalize(trimmed)
  if (
    normalized === '' ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.startsWith('/') ||
    normalized.endsWith('/')
  ) {
    return null
  }
  return normalized
}

function parseHashLineRange(raw: string | null): { startLine?: number; endLine?: number } {
  if (raw === null || raw === '') return {}
  const match = /^(\d+)(?:-(\d+))?$/.exec(raw)
  if (match === null) return {}
  const startLine = parsePositiveInt(match[1]!)
  if (startLine === null) return {}
  if (match[2] === undefined) return { startLine }
  const endLine = parsePositiveInt(match[2])
  if (endLine === null || endLine < startLine) return { startLine }
  return { startLine, endLine }
}

/** Namespace prefixes of primary/split screen params in the hash query string (mutually exclusive). */
export const PRIMARY_SCREEN_PARAM_PREFIX = 'sp.'
export const SPLIT_SCREEN_PARAM_PREFIX = 'ssp.'

/** Query param names of the target env (agent draft env carries node+cwd; skills center carries node only) in the hash. */
const AGENT_NODE_PARAM = 'node'
const AGENT_CWD_PARAM = 'cwd'

/** Extract an agent draft env from the query string (only non-empty values apply; empty strings count as unset). */
function extractTargetEnv(params: URLSearchParams): { nodeId?: string; cwd?: string } {
  const node = params.get(AGENT_NODE_PARAM)
  const cwd = params.get(AGENT_CWD_PARAM)
  return {
    ...(node !== null && node !== '' ? { nodeId: node } : {}),
    ...(cwd !== null && cwd !== '' ? { cwd } : {}),
  }
}

/** Extract the skills center node scope from the query string (node only; empty counts as Hub unset). */
function extractSkillNodeEnv(params: URLSearchParams): { nodeId?: string } {
  const node = params.get(AGENT_NODE_PARAM)
  return node !== null && node !== '' ? { nodeId: node } : {}
}

/** Attach fields only when env params are actually carried, keeping the shape of env-less targets stable. */
function applyTargetEnv(
  target: { kind: 'agent'; profileId: string } | { kind: 'skills'; skillId?: string },
  env: { nodeId?: string; cwd?: string },
): ResolvedTarget {
  return env.nodeId === undefined && env.cwd === undefined ? target : { ...target, ...env }
}

/** Serialize the env params of an env-carrying target (agent draft env or skills node scope; escaping handled by URLSearchParams). */
function formatTargetEnvParams(target: ResolvedTarget): Array<[string, string]> {
  if (target.kind === 'skills') {
    return target.nodeId !== undefined && target.nodeId !== '' ? [[AGENT_NODE_PARAM, target.nodeId]] : []
  }
  if (target.kind !== 'agent') return []
  const pairs: Array<[string, string]> = []
  if (target.nodeId !== undefined && target.nodeId !== '') pairs.push([AGENT_NODE_PARAM, target.nodeId])
  if (target.cwd !== undefined && target.cwd !== '') pairs.push([AGENT_CWD_PARAM, target.cwd])
  return pairs
}

/** Strictly parse one `sp.<k>=<v>` / `ssp.<k>=<v>` param: invalid keys / empty values return null (`URLSearchParams` already decoded the query value once). */
function parseNamespacedParam(
  rawKey: string,
  rawValue: string,
  prefix: string,
): { key: string; value: string } | null {
  if (!rawKey.startsWith(prefix)) return null
  const key = rawKey.slice(prefix.length)
  if (key === '' || !SCREEN_PARAM_KEY_PATTERN.test(key) || isPrototypeParamKey(key)) return null
  if (rawValue === '') return null
  return { key, value: rawValue }
}

/** Extract namespaced screen params from the query string; invalid entries and duplicate keys are dropped (silent intrusion hardening). */
function extractScreenParams(
  params: URLSearchParams,
  prefix: string,
): Record<string, string> | undefined {
  const candidates = new Map<string, { key: string; value: string } | null>()
  const duplicates = new Set<string>()
  for (const [rawKey, rawValue] of params) {
    if (candidates.has(rawKey)) {
      duplicates.add(rawKey)
      continue
    }
    candidates.set(rawKey, parseNamespacedParam(rawKey, rawValue, prefix))
  }
  const result: Record<string, string> = {}
  for (const [rawKey, parsed] of candidates) {
    if (duplicates.has(rawKey) || parsed === null) continue
    result[parsed.key] = parsed.value
  }
  return Object.keys(result).length === 0 ? undefined : result
}

/** Serialize screen params in lexicographic order (escaping handled by URLSearchParams). */
function formatScreenParams(
  target: ResolvedTarget,
  prefix: string,
): Array<[string, string]> {
  if ((target.kind !== 'screen' && target.kind !== 'overview') || target.params === undefined) return []
  return Object.keys(target.params)
    .filter((key) => SCREEN_PARAM_KEY_PATTERN.test(key) && !isPrototypeParamKey(key) && target.params![key] !== '')
    .sort()
    .map((key) => [`${prefix}${key}`, target.params![key]] as [string, string])
}

/**
 * Parse one canonical target path (shared by the primary path and the path
 * part of a split value). Split hierarchy by bare slashes first, then decode
 * each segment — an encoded slash inside a segment (%2F) never breaks the
 * hierarchy; extra levels / empty segments / invalid encodings invalidate the
 * whole target (null), never silently taking a prefix.
 */
function parseTargetValue(raw: string): ResolvedTarget | null {
  if (raw.startsWith('c/')) {
    const conversationId = parsePositiveInt(raw.slice(2))
    return conversationId === null ? null : { kind: 'conversation', conversationId }
  }
  if (raw.startsWith('a/')) {
    const rest = raw.slice(2)
    // An encoded profileId contains no bare slash; extra slashes are invalid, never silently taking a prefix.
    if (rest === '' || rest.includes('/')) return null
    const profileId = decodeSegment(rest)
    if (profileId === null) return null
    return { kind: 'agent', profileId }
  }
  if (raw === 'overview') {
    return { kind: 'overview' }
  }
  if (raw.startsWith('views/')) {
    const rest = raw.slice('views/'.length)
    const slashIdx = rest.indexOf('/')
    if (slashIdx <= 0 || slashIdx === rest.length - 1 || rest.indexOf('/', slashIdx + 1) !== -1) return null
    const pluginId = decodeSegment(rest.slice(0, slashIdx))
    const screenId = decodeSegment(rest.slice(slashIdx + 1))
    if (pluginId === null || screenId === null) return null
    return { kind: 'screen', pluginId, screenId }
  }
  if (raw.startsWith('settings/')) {
    const rest = raw.slice('settings/'.length)
    if (rest === '') return null
    const slashIdx = rest.indexOf('/')
    const center = slashIdx === -1 ? rest : rest.slice(0, slashIdx)
    if (slashIdx === -1) {
      // Center list page (no sub-item)
      if (center === 'profiles') return { kind: 'profiles' }
      if (center === 'models') return { kind: 'models' }
      if (center === 'skills') return { kind: 'skills' }
      if (center === 'nodes') return { kind: 'nodes' }
      if (center === 'plugins') return { kind: 'plugins' }
      return null
    }
    const sub = rest.slice(slashIdx + 1)
    if (center === 'models') return parseModelsSubTarget(sub)
    if (center === 'plugins') return parsePluginsSubTarget(sub)
    if (center === 'profiles') return parseProfilesSubTarget(sub)
    // Single-sub-item centers: exactly one path segment
    if (sub === '' || sub.includes('/')) return null
    const subId = decodeSegment(sub)
    if (subId === null) return null
    if (center === 'skills') return { kind: 'skills', skillId: subId }
    if (center === 'nodes') return { kind: 'nodes', nodeId: subId }
    return null
  }
  return null
}

/**
 * Parse the profiles center sub-path:
 * - `templates` -> `{ kind: 'profiles', tab: 'templates' }`
 * - `templates/<templateId>` -> `{ kind: 'profiles', tab: 'templates', templateId }`
 * - `<profileId>` (non-'templates', single segment) -> `{ kind: 'profiles', profileId }`
 * `templates` is a reserved segment (global templates tab) and is never treated as a profileId.
 */
function parseProfilesSubTarget(sub: string): ResolvedTarget | null {
  if (sub === '') return null
  const slashIdx = sub.indexOf('/')
  const first = slashIdx === -1 ? sub : sub.slice(0, slashIdx)
  if (first === '') return null
  if (first === 'templates') {
    if (slashIdx === -1) return { kind: 'profiles', tab: 'templates' }
    const rest = sub.slice(slashIdx + 1)
    if (rest === '' || rest.includes('/')) return null
    const templateId = decodeSegment(rest)
    return templateId === null ? null : { kind: 'profiles', tab: 'templates', templateId }
  }
  if (slashIdx !== -1) return null
  const profileId = decodeSegment(first)
  return profileId === null ? null : { kind: 'profiles', profileId }
}

/**
 * Parse the plugins center sub-path:
 * - `core` -> `{ kind: 'plugins', tab: 'core' }`
 * - `core/<coreOwner>` -> `{ kind: 'plugins', tab: 'core', coreOwner }`
 * - `core/<coreOwner>/<coreAction>` -> `{ kind: 'plugins', tab: 'core', coreOwner, coreAction }`
 * - `<pluginId>` (non-'core', single segment) -> `{ kind: 'plugins', pluginId }`
 * `core` is a reserved segment (kernel capabilities tab) and is never treated as a pluginId.
 */
function parsePluginsSubTarget(sub: string): ResolvedTarget | null {
  if (sub === '') return null
  const slashIdx = sub.indexOf('/')
  const first = slashIdx === -1 ? sub : sub.slice(0, slashIdx)
  if (first === '') return null
  if (first === 'core') {
    if (slashIdx === -1) return { kind: 'plugins', tab: 'core' }
    const rest = sub.slice(slashIdx + 1)
    if (rest === '') return null
    const actionSlashIdx = rest.indexOf('/')
    if (actionSlashIdx === -1) {
      const coreOwner = decodeSegment(rest)
      return coreOwner === null ? null : { kind: 'plugins', tab: 'core', coreOwner }
    }
    const ownerSeg = rest.slice(0, actionSlashIdx)
    const actionSeg = rest.slice(actionSlashIdx + 1)
    if (ownerSeg === '' || actionSeg === '' || actionSeg.includes('/')) return null
    const coreOwner = decodeSegment(ownerSeg)
    const coreAction = decodeSegment(actionSeg)
    if (coreOwner === null || coreAction === null) return null
    return { kind: 'plugins', tab: 'core', coreOwner, coreAction }
  }
  if (slashIdx !== -1) return null
  const pluginId = decodeSegment(first)
  return pluginId === null ? null : { kind: 'plugins', pluginId }
}

/**
 * Parse the models center sub-path: `defaults` | `<providerId>` | `<providerId>/defaults`.
 * `defaults` is a reserved segment (global-default tab, continuing the old
 * virtual-card semantics) and is never treated as a providerId;
 * `<providerId>/defaults` expresses "provider drawer + global-default tab"
 * (keeping the current tab when a provider opens in the split).
 */
function parseModelsSubTarget(sub: string): ResolvedTarget | null {
  const slashIdx = sub.indexOf('/')
  const first = slashIdx === -1 ? sub : sub.slice(0, slashIdx)
  if (first === '') return null
  if (first === 'defaults') {
    return slashIdx === -1 ? { kind: 'models', tab: 'defaults' } : null
  }
  const providerId = decodeSegment(first)
  if (providerId === null) return null
  if (slashIdx === -1) return { kind: 'models', providerId }
  if (sub.slice(slashIdx + 1) !== 'defaults') return null
  return { kind: 'models', providerId, tab: 'defaults' }
}

function formatTargetValue(target: ResolvedTarget): string {
  if (target.kind === 'conversation') return `c/${target.conversationId}`
  if (target.kind === 'agent') return `a/${encodeSegment(target.profileId)}`
  if (target.kind === 'overview') return 'overview'
  if (target.kind === 'screen') return `views/${encodeSegment(target.pluginId)}/${encodeSegment(target.screenId)}`
  if (target.kind === 'plugins') {
    if (target.tab === 'core' || (target.coreOwner !== undefined && target.coreOwner !== '')) {
      const parts = ['settings/plugins/core']
      if (target.coreOwner !== undefined && target.coreOwner !== '') {
        parts.push(encodeSegment(target.coreOwner))
        if (target.coreAction !== undefined && target.coreAction !== '') {
          parts.push(encodeSegment(target.coreAction))
        }
      }
      return parts.join('/')
    }
    // `core` is a reserved segment, never serialized as a pluginId (plugins is the default tab and is not serialized)
    return target.pluginId === undefined || target.pluginId === '' || target.pluginId === 'core'
      ? 'settings/plugins'
      : `settings/plugins/${encodeSegment(target.pluginId)}`
  }
  if (target.kind === 'profiles') {
    if (target.tab === 'templates' || (target.templateId !== undefined && target.templateId !== '')) {
      return target.templateId !== undefined && target.templateId !== ''
        ? `settings/profiles/templates/${encodeSegment(target.templateId)}`
        : 'settings/profiles/templates'
    }
    return target.profileId === undefined || target.profileId === '' || target.profileId === 'templates'
      ? 'settings/profiles'
      : `settings/profiles/${encodeSegment(target.profileId)}`
  }
  if (target.kind === 'skills') {
    return target.skillId === undefined || target.skillId === '' ? 'settings/skills' : `settings/skills/${encodeSegment(target.skillId)}`
  }
  if (target.kind === 'nodes') {
    return target.nodeId === undefined || target.nodeId === '' ? 'settings/nodes' : `settings/nodes/${encodeSegment(target.nodeId)}`
  }
  if (target.kind === 'models') {
    const parts = ['settings/models']
    // `defaults` is a reserved segment, never serialized as a providerId (providers is the default tab and is not serialized)
    if (target.providerId !== undefined && target.providerId !== '' && target.providerId !== 'defaults') {
      parts.push(encodeSegment(target.providerId))
    }
    if (target.tab === 'defaults') parts.push('defaults')
    return parts.join('/')
  }
  return ''
}

function parseRightTargetValue(raw: string): Exclude<ResolvedTarget, { kind: 'conversation' }> | null {
  const queryIdx = raw.indexOf('?')
  const path = queryIdx === -1 ? raw : raw.slice(0, queryIdx)
  const baseTarget = parseTargetValue(path)
  if (baseTarget === null || baseTarget.kind === 'conversation') return null
  if (queryIdx === -1) return baseTarget
  const params = new URLSearchParams(raw.slice(queryIdx + 1))
  if (baseTarget.kind === 'agent') {
    return applyTargetEnv(baseTarget, extractTargetEnv(params)) as Exclude<ResolvedTarget, { kind: 'conversation' }>
  }
  if (baseTarget.kind === 'skills') {
    return applyTargetEnv(baseTarget, extractSkillNodeEnv(params)) as Exclude<ResolvedTarget, { kind: 'conversation' }>
  }
  if (baseTarget.kind === 'screen' || baseTarget.kind === 'overview') {
    return applyScreenParams(
      baseTarget,
      extractScreenParams(params, SPLIT_SCREEN_PARAM_PREFIX),
    ) as Exclude<ResolvedTarget, { kind: 'conversation' }>
  }
  return baseTarget
}

function formatRightTargetValue(
  target: Exclude<ResolvedTarget, { kind: 'conversation' }>,
  includeScreenParams = false,
): string {
  const base = formatTargetValue(target)
  const queryParams: Array<[string, string]> = [...formatTargetEnvParams(target)]
  if (includeScreenParams) {
    queryParams.push(...formatScreenParams(target, SPLIT_SCREEN_PARAM_PREFIX))
  }
  if (queryParams.length === 0) return base
  const query = new URLSearchParams(queryParams).toString()
  return `${base}?${query}`
}

/**
 * Serialize a primary `ResolvedTarget` into a single canonical token reusing the
 * exact URL hash path + env (`node`/`cwd`) + `sp.*` screen param encoding.
 */
export function formatResolvedTargetToken(target: ResolvedTarget): string {
  const base = formatTargetValue(target)
  const query: Array<[string, string]> = [
    ...formatTargetEnvParams(target),
    ...formatScreenParams(target, PRIMARY_SCREEN_PARAM_PREFIX),
  ]
  if (query.length === 0) return base
  return `${base}?${new URLSearchParams(query).toString()}`
}

/**
 * Strictly parse a canonical `ResolvedTarget` token produced by
 * `formatResolvedTargetToken` (returns `null` on invalid path/encoding).
 */
export function parseResolvedTargetToken(raw: string): ResolvedTarget | null {
  if (raw === '') return null
  const queryIdx = raw.indexOf('?')
  const path = queryIdx === -1 ? raw : raw.slice(0, queryIdx)
  let target = parseTargetValue(path)
  if (target === null) return null
  if (queryIdx === -1) return target
  const params = new URLSearchParams(raw.slice(queryIdx + 1))
  if (target.kind === 'agent') {
    target = applyTargetEnv(target, extractTargetEnv(params))
  } else if (target.kind === 'skills') {
    target = applyTargetEnv(target, extractSkillNodeEnv(params))
  } else if (target.kind === 'screen' || target.kind === 'overview') {
    target = applyScreenParams(target, extractScreenParams(params, PRIMARY_SCREEN_PARAM_PREFIX))
  }
  return target
}

export function formatRightFrameToken(
  frame: RightStageFrame,
  options?: { includeScreenParams?: boolean },
): string {
  if (frame.kind === 'conversation') {
    return `c/${frame.conversationId}`
  }
  if (frame.kind === 'workbench') {
    const tab = normalizeWorkbenchTab(frame.tab)
    return frame.conversationId !== undefined ? `wb@${frame.conversationId}/${tab}` : `wb/${tab}`
  }
  if (frame.kind === 'file') {
    const query = new URLSearchParams()
    query.set('path', frame.path.trim())
    if (frame.startLine !== undefined && Number.isSafeInteger(frame.startLine) && frame.startLine > 0) {
      const lineStr =
        frame.endLine !== undefined && Number.isSafeInteger(frame.endLine) && frame.endLine >= frame.startLine
          ? `${frame.startLine}-${frame.endLine}`
          : String(frame.startLine)
      query.set('line', lineStr)
    }
    return `file@${frame.conversationId}?${query.toString()}`
  }
  if (frame.kind === 'artifact') {
    const base = `artifact/${encodeSegment(frame.artifactId.trim())}`
    if (frame.conversationId !== undefined && Number.isSafeInteger(frame.conversationId) && frame.conversationId > 0) {
      return `${base}?conv=${frame.conversationId}`
    }
    return base
  }
  return formatRightTargetValue(frame, options?.includeScreenParams === true)
}

export function parseRightFrameToken(raw: string): RightStageFrame | null {
  if (raw.startsWith('c/')) {
    const conversationId = parsePositiveInt(raw.slice(2))
    return conversationId !== null ? { kind: 'conversation', conversationId } : null
  }
  if (raw.startsWith('wb@')) {
    const rest = raw.slice(3)
    const slash = rest.indexOf('/')
    if (slash <= 0) return null
    const conversationId = parsePositiveInt(rest.slice(0, slash))
    const tab = rest.slice(slash + 1)
    if (conversationId === null || !isValidRightTabToken(tab)) return null
    return { kind: 'workbench', conversationId, tab: normalizeWorkbenchTab(tab) }
  }
  if (raw.startsWith('wb/')) {
    const tab = raw.slice(3)
    if (!isValidRightTabToken(tab)) return null
    return { kind: 'workbench', tab: normalizeWorkbenchTab(tab) }
  }
  if (raw.startsWith('file@')) {
    const qIdx = raw.indexOf('?')
    if (qIdx === -1) return null
    const conversationId = parsePositiveInt(raw.slice('file@'.length, qIdx))
    if (conversationId === null) return null
    const sub = new URLSearchParams(raw.slice(qIdx + 1))
    const rawPath = sub.get('path')
    if (rawPath === null) return null
    const path = normalizeHashWorkspacePath(rawPath)
    if (path === null) return null
    const lineRange = parseHashLineRange(sub.get('line'))
    return { kind: 'file', conversationId, path, ...lineRange }
  }
  if (raw.startsWith('artifact/')) {
    const qIdx = raw.indexOf('?')
    const pathPart = qIdx === -1 ? raw : raw.slice(0, qIdx)
    const rawArtifact = pathPart.slice('artifact/'.length)
    if (rawArtifact === '' || rawArtifact.includes('/')) return null
    const artifactId = decodeSegment(rawArtifact)
    if (artifactId === null) return null
    if (qIdx === -1) return { kind: 'artifact', artifactId }
    const sub = new URLSearchParams(raw.slice(qIdx + 1))
    const convId = parsePositiveInt(sub.get('conv') ?? '')
    return convId !== null
      ? { kind: 'artifact', artifactId, conversationId: convId }
      : { kind: 'artifact', artifactId }
  }
  return parseRightTargetValue(raw)
}

function parseRightFrameTokens(
  tokens: readonly string[],
  sspParams: Record<string, string> | undefined,
): RightStageFrame | null {
  for (let i = tokens.length - 1; i >= 0; i -= 1) {
    const parsed = parseRightFrameToken(tokens[i]!)
    if (parsed !== null) {
      if (sspParams !== undefined && (parsed.kind === 'screen' || parsed.kind === 'overview')) {
        return { ...parsed, params: sspParams }
      }
      return parsed
    }
  }
  return null
}

function parseActiveModal(params: URLSearchParams): ActiveModal {
  const key = params.get('modal')
  if (key === null || key === '') return null
  if (!Object.hasOwn(MODAL_KEY_TO_KIND, key)) return null
  const kind = MODAL_KEY_TO_KIND[key as keyof typeof MODAL_KEY_TO_KIND]
  const id = params.get('id')
  const subId = id !== null && id !== '' ? id : undefined
  switch (kind) {
    case 'artifact-preview':
      // The artifact deep-link id is required: a missing one means an invalid modal.
      if (subId === undefined) return null
      const conversationId = parsePositiveInt(params.get('conv') ?? '')
      return conversationId === null
        ? { kind: 'artifact-preview', artifactId: subId }
        : { kind: 'artifact-preview', artifactId: subId, conversationId }
    case 'workspace-file': {
      const fileConvId = parsePositiveInt(params.get('conv') ?? '')
      if (fileConvId === null) return null
      const rawPath = params.get('path')
      if (rawPath === null) return null
      const path = normalizeHashWorkspacePath(rawPath)
      if (path === null) return null
      const lineRange = parseHashLineRange(params.get('line'))
      return { kind: 'workspace-file', conversationId: fileConvId, path, ...lineRange }
    }
    case 'skill-preview': {
      if (subId === undefined) return null
      const skillConvId = parsePositiveInt(params.get('conv') ?? '')
      return skillConvId === null
        ? { kind: 'skill-preview', skillId: subId }
        : { kind: 'skill-preview', skillId: subId, conversationId: skillConvId }
    }
  }
}

/** Split a raw hash: strip `#`, separate path and query at the first `?`, trim leading/trailing slashes from the path. */
function splitHash(rawHash: string): { path: string; params: URLSearchParams } {
  const raw = rawHash.startsWith('#') ? rawHash.slice(1) : rawHash
  const queryIdx = raw.indexOf('?')
  return {
    path: (queryIdx === -1 ? raw : raw.slice(0, queryIdx)).replace(/^\/+/, '').replace(/\/+$/, ''),
    params: new URLSearchParams(queryIdx === -1 ? '' : raw.slice(queryIdx + 1)),
  }
}

/**
 * Whether the entry hash explicitly expresses a primary target: empty hashes,
 * query-only hashes and invalid paths are all false (the parse-default
 * fallback to the profile center is not an explicit target). The landing
 * decision consults only this function and modal deep links; the landing
 * policy itself belongs to the product layer (HelmxStoreProvider).
 */
export interface StoreBootLocation {
  location: WorkspaceLocationState
  needsHomeLanding: boolean
}

export function readBootLocation(): StoreBootLocation {
  const rawHash = typeof window !== 'undefined' ? window.location.hash : ''
  const parsed = parseLocationHash(rawHash)
  return {
    location: parsed,
    needsHomeLanding: !hashHasPrimaryTarget(rawHash) && parsed.activeModal === null && parsed.rightFrame === null,
  }
}

export function hashHasPrimaryTarget(rawHash: string): boolean {
  return parseTargetValue(splitHash(rawHash).path) !== null
}

/**
 * Parse a `#/path?searchParams` hash. Every invalid segment (including all
 * legacy path shapes) falls back to the defaults (profile center
 * `#/settings/profiles` / empty right stage / no modal) — never
 * throws and never produces NaN; the landing upgrade for "entries without an
 * explicit primary target" (replace to the conversation space once auth and
 * data are ready) belongs to HelmxStoreProvider; this function stays pure
 * parsing.
 */
export function parseLocationHash(rawHash: string): WorkspaceLocationState {
  const { path, params } = splitHash(rawHash)
  let primaryTarget = parseTargetValue(path) ?? DEFAULT_PRIMARY
  // The draft env of an agent standby primary comes from top-level node/cwd
  // params; the node scope of a skills center primary comes from top-level node;
  // env values of a right-stage target are encoded inside the `right` token itself.
  if (primaryTarget.kind === 'agent') {
    primaryTarget = applyTargetEnv(primaryTarget, extractTargetEnv(params))
  } else if (primaryTarget.kind === 'skills') {
    primaryTarget = applyTargetEnv(primaryTarget, extractSkillNodeEnv(params))
  }
  const sspParams = extractScreenParams(params, SPLIT_SCREEN_PARAM_PREFIX)

  const state: WorkspaceLocationState = {
    primaryTarget:
      primaryTarget.kind === 'screen' || primaryTarget.kind === 'overview'
        ? applyScreenParams(primaryTarget, extractScreenParams(params, PRIMARY_SCREEN_PARAM_PREFIX))
        : primaryTarget,
    rightFrame: parseRightFrameTokens(params.getAll('right'), sspParams),
    activeModal: parseActiveModal(params),
  }
  Object.defineProperty(state, 'target', {
    get() {
      return this.primaryTarget
    },
    enumerable: false,
    configurable: true,
  })
  return state
}

/** Attach the params field only when valid params exist, keeping param-less screen/overview targets shape-stable. */
function applyScreenParams(
  target:
    | ({ kind: 'screen'; pluginId: string; screenId: string } | { kind: 'overview' }) & { params?: Record<string, string> },
  params: Record<string, string> | undefined,
): ResolvedTarget {
  return params === undefined ? target : { ...target, params }
}

/** Always return the canonical form starting with `#/`; the default state outputs `#/settings/profiles`; command-palette is never serialized. */
export function formatLocationHash(state: WorkspaceLocationState): string {
  const query: Array<[string, string]> = []
  // The env (node/cwd) of an agent standby target (draft env) or a skills center target (physical scope) serializes into the primary's top-level namespace; the right stage carries its own inside the `right` token.
  query.push(...formatTargetEnvParams(state.primaryTarget))
  // Primary/right screen params occupy the sp.* / ssp.* namespaces respectively: the same screen open twice never crosses params.
  query.push(...formatScreenParams(state.primaryTarget, PRIMARY_SCREEN_PARAM_PREFIX))
  if (state.rightFrame !== null) {
    const normalizedRight = normalizeRightStageFrame(state.rightFrame)
    query.push(['right', formatRightFrameToken(normalizedRight)])
    if (normalizedRight.kind === 'screen' || normalizedRight.kind === 'overview') {
      query.push(...formatScreenParams(normalizedRight, SPLIT_SCREEN_PARAM_PREFIX))
    }
  }
  const modal = state.activeModal
  // command-palette, shortcuts and hub-changelog are ephemeral UI: never serialized into the URL hash.
  if (modal !== null && modal.kind !== 'command-palette' && modal.kind !== 'shortcuts' && modal.kind !== 'hub-changelog') {
    query.push(['modal', MODAL_KIND_TO_KEY[modal.kind]])
    if (modal.kind === 'artifact-preview') {
      query.push(['id', modal.artifactId])
      if (modal.conversationId !== undefined && Number.isSafeInteger(modal.conversationId) && modal.conversationId > 0) {
        query.push(['conv', String(modal.conversationId)])
      }
    } else if (modal.kind === 'workspace-file') {
      query.push(['conv', String(modal.conversationId)])
      query.push(['path', modal.path])
      if (modal.startLine !== undefined && Number.isSafeInteger(modal.startLine) && modal.startLine > 0) {
        const lineStr =
          modal.endLine !== undefined && Number.isSafeInteger(modal.endLine) && modal.endLine >= modal.startLine
            ? `${modal.startLine}-${modal.endLine}`
            : String(modal.startLine)
        query.push(['line', lineStr])
      }
    } else if (modal.kind === 'skill-preview') {
      query.push(['id', modal.skillId])
      if (modal.conversationId !== undefined && Number.isSafeInteger(modal.conversationId) && modal.conversationId > 0) {
        query.push(['conv', String(modal.conversationId)])
      }
    }
  }
  const search = new URLSearchParams(query).toString()
  return `#/${formatTargetValue(state.primaryTarget)}${search === '' ? '' : `?${search}`}`
}

/** command-palette, shortcuts and hub-changelog are transient modals and never participate in location comparison (consistent with staying out of the URL). */
const normalizeModal = (modal: ActiveModal): PersistedModal | null =>
  modal === null || modal.kind === 'command-palette' || modal.kind === 'shortcuts' || modal.kind === 'hub-changelog' ? null : modal

/** Compare location fields one by one (primary, rightFrame, persisted modal). */
export function isSameLocationState(a: WorkspaceLocationState, b: WorkspaceLocationState): boolean {
  if (!isSameResolvedTarget(a.primaryTarget, b.primaryTarget)) return false
  if ((a.rightFrame === null) !== (b.rightFrame === null)) return false
  if (a.rightFrame !== null && b.rightFrame !== null && !isSameRightStageFrame(a.rightFrame, b.rightFrame)) {
    return false
  }
  const modalA = normalizeModal(a.activeModal)
  const modalB = normalizeModal(b.activeModal)
  if ((modalA === null) !== (modalB === null)) return false
  if (modalA === null || modalB === null) return true
  if (modalA.kind !== modalB.kind) return false
  if (modalA.kind === 'artifact-preview' && modalB.kind === 'artifact-preview') {
    return modalA.artifactId === modalB.artifactId
      && (modalA.conversationId ?? undefined) === (modalB.conversationId ?? undefined)
  }
  if (modalA.kind === 'workspace-file' && modalB.kind === 'workspace-file') {
    return modalA.conversationId === modalB.conversationId
      && modalA.path === modalB.path
      && (modalA.startLine ?? undefined) === (modalB.startLine ?? undefined)
      && (modalA.endLine ?? undefined) === (modalB.endLine ?? undefined)
  }
  if (modalA.kind === 'skill-preview' && modalB.kind === 'skill-preview') {
    return modalA.skillId === modalB.skillId
      && (modalA.conversationId ?? undefined) === (modalB.conversationId ?? undefined)
  }
  return true
}

/** Same screen coordinate (identical kind/pluginId/screenId) counts as the same location; param differences are not coordinate changes. */
const isSameScreenSlot = (a: ResolvedTarget | null, b: ResolvedTarget | null): boolean => {
  if (a === null || b === null) return a === b
  if (a.kind !== 'screen' || b.kind !== 'screen') return false
  return a.pluginId === b.pluginId && a.screenId === b.screenId
}

/** The same overview coordinate is the same location slot; filter-param-only changes are not coordinate-level switches. */
const isSameOverviewSlot = (a: ResolvedTarget | null, b: ResolvedTarget | null): boolean => {
  if (a === null || b === null) return a === b
  if (a.kind !== 'overview' || b.kind !== 'overview') return false
  return true
}

/** The same agent standby coordinate (identical profileId) is the same location slot; draft-env-only changes are not coordinate-level switches. */
const isSameAgentSlot = (a: ResolvedTarget | null, b: ResolvedTarget | null): boolean => {
  if (a === null || b === null) return a === b
  if (a.kind !== 'agent' || b.kind !== 'agent') return false
  return a.profileId === b.profileId
}

/** The same center coordinate (both kinds being that first-level full-screen center) is the same primary-stage slot; drawer switches or closes are not coordinate-level switches. */
const isSamePrimaryCenterSlot = (a: ResolvedTarget | null, b: ResolvedTarget | null): boolean => {
  if (a === null || b === null) return a === b
  if (a.kind === 'plugins' && b.kind === 'plugins') return true
  if (a.kind === 'profiles' && b.kind === 'profiles') return true
  if (a.kind === 'skills' && b.kind === 'skills') return true
  if (a.kind === 'nodes' && b.kind === 'nodes') return true
  if (a.kind === 'models' && b.kind === 'models') return true
  return false
}

/** Whether the primary location changed at coordinate level (conversation id change, agent coordinate change, screen/overview coordinate change, view-type change). */
const isTargetSlotChanged = (prev: ResolvedTarget | null, next: ResolvedTarget | null): boolean =>
  !isSameResolvedTarget(prev, next) && !isSameScreenSlot(prev, next) && !isSameOverviewSlot(prev, next) && !isSameAgentSlot(prev, next) && !isSamePrimaryCenterSlot(prev, next)

/**
 * Decide whether a state transition deserves a history-stack entry (pushState):
 * - primary slot change, right-stage push/switch, modal toggle or modal kind change ->
 *   push (restorable via forward/back);
 * - the same screen target with only params changed, the same overview target
 *   with only filter params changed, or the same agent standby target with
 *   only a draft env (node/cwd) change -> replace, so filter/env adjustments
 *   do not pollute the back stack on every keystroke; force a push
 *   explicitly at the call site when needed;
 * - artifact preview switching to a different artifactId -> push (every
 *   preview is an independently reachable view);
 * - switching sub-items within one list modal, or switching tabs while the
 *   workbench / right-stage conversation is already open -> replace.
 */
export function shouldPushLocationHistory(prev: WorkspaceLocationState, next: WorkspaceLocationState): boolean {
  // Opening a center drawer from its list (no id -> id) pushes, so browser back closes the drawer
  if (isOpeningCenterDrawer(prev.primaryTarget, next.primaryTarget)) {
    return true
  }
  // Skills center scope switches are coordinate-level data-source changes -> push.
  if (isSkillsScopeChanged(prev.primaryTarget, next.primaryTarget)) return true
  if (isTargetSlotChanged(prev.primaryTarget, next.primaryTarget)) return true
  if (shouldPushRightStageFrameHistory(prev.rightFrame, next.rightFrame)) return true
  const prevModal = normalizeModal(prev.activeModal)
  const nextModal = normalizeModal(next.activeModal)
  if ((prevModal === null) !== (nextModal === null)) return true
  if (prevModal === null || nextModal === null) return false
  if (prevModal.kind !== nextModal.kind) return true
  if (prevModal.kind === 'artifact-preview' && nextModal.kind === 'artifact-preview') {
    return prevModal.artifactId !== nextModal.artifactId
      || (prevModal.conversationId ?? undefined) !== (nextModal.conversationId ?? undefined)
  }
  if (prevModal.kind === 'workspace-file' && nextModal.kind === 'workspace-file') {
    return prevModal.conversationId !== nextModal.conversationId
      || prevModal.path !== nextModal.path
      || (prevModal.startLine ?? undefined) !== (nextModal.startLine ?? undefined)
      || (prevModal.endLine ?? undefined) !== (nextModal.endLine ?? undefined)
  }
  if (prevModal.kind === 'skill-preview' && nextModal.kind === 'skill-preview') {
    return prevModal.skillId !== nextModal.skillId
      || (prevModal.conversationId ?? undefined) !== (nextModal.conversationId ?? undefined)
  }
  return false
}

export type HashSerializable =
  | WorkspaceLocationState
  | { target: ResolvedTarget; rightFrame?: RightStageFrame | null; activeModal?: ActiveModal }
  | { primaryTarget: ResolvedTarget; rightFrame?: RightStageFrame | null; activeModal?: ActiveModal }
  | ResolvedTarget

/**
 * Hash serialization contract helper.
 * Accepts a WorkspaceLocationState, a partial object carrying target/primaryTarget, or a bare ResolvedTarget.
 */
export function serializeHash(input: HashSerializable): string {
  if (
    'kind' in input &&
    (input.kind === 'conversation' ||
      input.kind === 'agent' ||
      input.kind === 'screen' ||
      input.kind === 'overview' ||
      input.kind === 'plugins' ||
      input.kind === 'profiles' ||
      input.kind === 'skills' ||
      input.kind === 'nodes' ||
      input.kind === 'models')
  ) {
    return formatLocationHash({
      primaryTarget: input,
      rightFrame: null,
      activeModal: null,
    })
  }
  const primaryTarget: ResolvedTarget =
    'primaryTarget' in input
      ? input.primaryTarget
      : 'target' in input
        ? input.target
        : DEFAULT_PRIMARY

  return formatLocationHash({
    primaryTarget,
    rightFrame: input.rightFrame ?? null,
    activeModal: input.activeModal ?? null,
  })
}
