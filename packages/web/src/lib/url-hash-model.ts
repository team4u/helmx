import { normalizeTargetPath, pathRulesForShape, targetPathShape } from '@helmx/protocol/browser'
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
import { decodeSegment, encodeSegment, formatTargetValue, parsePositiveInt, parseTargetValue } from './target-path-model.js'

/**
 * Symmetric `history.back()` fallback: when the store wants a hash that equals the browser's
 * previous history entry it calls `history.back()` instead of pushing. If the resulting
 * hashchange has not landed within this window, the latest location is flushed to the address
 * bar via replaceState so navigation never stalls.
 */
export const SYMMETRIC_BACK_FALLBACK_MS = 120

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

function normalizeHashWorkspacePath(raw: string): string | null {
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.includes('\0')) return null
  if (trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    if (trimmed === '~') return null
    const rest = trimmed.slice(2).replace(/\\/g, '/')
    if (rest === '' || rest.endsWith('/')) return null
    const normRest = pathRulesForShape('posix').normalize(rest)
    if (normRest === '' || normRest === '.' || normRest === '..' || normRest.startsWith('../') || normRest.startsWith('/') || normRest.endsWith('/')) {
      return null
    }
    return `~/${normRest}`
  }
  const shape = targetPathShape(trimmed)
  if (shape === 'win32') {
    const normR = normalizeTargetPath(trimmed, 'win32')
    if (!normR.ok) return null
    const norm = normR.path
    if (/^[A-Za-z]:\\$/.test(norm) || norm === '\\' || norm.endsWith('\\')) return null
    return norm
  }
  if (shape === 'posix') {
    const norm = pathRulesForShape('posix').normalize(trimmed)
    if (norm === '' || norm === '/' || norm.endsWith('/')) return null
    return norm
  }
  if (trimmed.includes('\\')) return null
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

/** `start-end` when a valid `endLine >= startLine` is carried, else the bare `startLine`. */
function formatLineRange(startLine: number, endLine: number | undefined): string {
  return endLine !== undefined && Number.isSafeInteger(endLine) && endLine >= startLine
    ? `${startLine}-${endLine}`
    : String(startLine)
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

/** Serialize screen/workbench route params in lexicographic order (escaping handled by URLSearchParams). */
function formatScreenParams(
  target: ResolvedTarget | RightStageFrame,
  prefix: string,
): Array<[string, string]> {
  if (
    (target.kind !== 'screen' && target.kind !== 'overview' && target.kind !== 'workbench') ||
    target.params === undefined
  ) {
    return []
  }
  return Object.keys(target.params)
    .filter((key) => SCREEN_PARAM_KEY_PATTERN.test(key) && !isPrototypeParamKey(key) && target.params![key] !== '')
    .sort()
    .map((key) => [`${prefix}${key}`, target.params![key]] as [string, string])
}

/**
 * Strictly parse a target token `<path>[?query]`: the path carries the coordinate and the query
 * re-attaches the agent / skills env (`node` / `cwd`) and the screen params of `screenParamPrefix`.
 */
function parseTargetToken(raw: string, screenParamPrefix: string): ResolvedTarget | null {
  const queryIdx = raw.indexOf('?')
  const path = queryIdx === -1 ? raw : raw.slice(0, queryIdx)
  const target = parseTargetValue(path)
  if (target === null || queryIdx === -1) return target
  const params = new URLSearchParams(raw.slice(queryIdx + 1))
  if (target.kind === 'agent') return applyTargetEnv(target, extractTargetEnv(params))
  if (target.kind === 'skills') return applyTargetEnv(target, extractSkillNodeEnv(params))
  if (target.kind === 'screen' || target.kind === 'overview') {
    return applyScreenParams(target, extractScreenParams(params, screenParamPrefix))
  }
  return target
}

function parseRightTargetValue(raw: string): Exclude<ResolvedTarget, { kind: 'conversation' }> | null {
  const target = parseTargetToken(raw, SPLIT_SCREEN_PARAM_PREFIX)
  return target !== null && target.kind !== 'conversation' ? target : null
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
  return raw === '' ? null : parseTargetToken(raw, PRIMARY_SCREEN_PARAM_PREFIX)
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
    const base = frame.conversationId !== undefined ? `wb@${frame.conversationId}/${tab}` : `wb/${tab}`
    if (options?.includeScreenParams === true) {
      const paramPairs = formatScreenParams(frame, SPLIT_SCREEN_PARAM_PREFIX)
      if (paramPairs.length > 0) {
        return `${base}?${new URLSearchParams(paramPairs).toString()}`
      }
    }
    return base
  }
  if (frame.kind === 'file') {
    const query = new URLSearchParams()
    query.set('path', frame.path.trim())
    if (frame.startLine !== undefined && Number.isSafeInteger(frame.startLine) && frame.startLine > 0) {
      query.set('line', formatLineRange(frame.startLine, frame.endLine))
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
    const qIdx = raw.indexOf('?')
    const pathPart = qIdx === -1 ? raw : raw.slice(0, qIdx)
    const rest = pathPart.slice(3)
    const slash = rest.indexOf('/')
    if (slash <= 0) return null
    const conversationId = parsePositiveInt(rest.slice(0, slash))
    const tab = rest.slice(slash + 1)
    if (conversationId === null || !isValidRightTabToken(tab)) return null
    const wbParams =
      qIdx === -1 ? undefined : extractScreenParams(new URLSearchParams(raw.slice(qIdx + 1)), SPLIT_SCREEN_PARAM_PREFIX)
    return {
      kind: 'workbench',
      conversationId,
      tab: normalizeWorkbenchTab(tab),
      ...(wbParams !== undefined ? { params: wbParams } : {}),
    }
  }
  if (raw.startsWith('wb/')) {
    const qIdx = raw.indexOf('?')
    const pathPart = qIdx === -1 ? raw : raw.slice(0, qIdx)
    const tab = pathPart.slice(3)
    if (!isValidRightTabToken(tab)) return null
    const wbParams =
      qIdx === -1 ? undefined : extractScreenParams(new URLSearchParams(raw.slice(qIdx + 1)), SPLIT_SCREEN_PARAM_PREFIX)
    return {
      kind: 'workbench',
      tab: normalizeWorkbenchTab(tab),
      ...(wbParams !== undefined ? { params: wbParams } : {}),
    }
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
      if (
        sspParams !== undefined &&
        (parsed.kind === 'screen' || parsed.kind === 'overview' || parsed.kind === 'workbench')
      ) {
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

  return {
    primaryTarget:
      primaryTarget.kind === 'screen' || primaryTarget.kind === 'overview'
        ? applyScreenParams(primaryTarget, extractScreenParams(params, PRIMARY_SCREEN_PARAM_PREFIX))
        : primaryTarget,
    rightFrame: parseRightFrameTokens(params.getAll('right'), sspParams),
    activeModal: parseActiveModal(params),
  }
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
    if (
      normalizedRight.kind === 'screen' ||
      normalizedRight.kind === 'overview' ||
      normalizedRight.kind === 'workbench'
    ) {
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
        query.push(['line', formatLineRange(modal.startLine, modal.endLine)])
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

/** Whether two persisted modals express the same deep link (id + optional conversation / line range). */
function isSamePersistedModal(a: PersistedModal, b: PersistedModal): boolean {
  if (a.kind !== b.kind) return false
  switch (a.kind) {
    case 'artifact-preview':
      return (
        b.kind === 'artifact-preview' &&
        a.artifactId === b.artifactId &&
        (a.conversationId ?? undefined) === (b.conversationId ?? undefined)
      )
    case 'workspace-file':
      return (
        b.kind === 'workspace-file' &&
        a.conversationId === b.conversationId &&
        a.path === b.path &&
        (a.startLine ?? undefined) === (b.startLine ?? undefined) &&
        (a.endLine ?? undefined) === (b.endLine ?? undefined)
      )
    case 'skill-preview':
      return (
        b.kind === 'skill-preview' &&
        a.skillId === b.skillId &&
        (a.conversationId ?? undefined) === (b.conversationId ?? undefined)
      )
  }
}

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
  return modalA === null || modalB === null || isSamePersistedModal(modalA, modalB)
}

/**
 * Coordinate identity of a primary target. Two targets sharing a slot differ only "inside" the same
 * coordinate: `sp.*` params of one screen, filters of the overview, the draft env of one agent
 * standby, or the drawer of one center. Screen coordinates encode both segments so an encoded
 * slash in `pluginId` vs `screenId` (`views/a%2Fb/c` vs `views/a/b%2Fc`) never collapses into one slot.
 */
const primarySlotKey = (target: ResolvedTarget | null): string => {
  if (target === null) return ''
  switch (target.kind) {
    case 'conversation':
      return `c/${target.conversationId}`
    case 'agent':
      return `a/${target.profileId}`
    case 'screen':
      return `views/${encodeSegment(target.pluginId)}/${encodeSegment(target.screenId)}`
    case 'overview':
      return 'overview'
    default:
      return `settings/${target.kind}`
  }
}

/** Whether the primary location changed at coordinate level (conversation id change, agent coordinate change, screen/overview coordinate change, view-type change). */
const isTargetSlotChanged = (prev: ResolvedTarget | null, next: ResolvedTarget | null): boolean =>
  !isSameResolvedTarget(prev, next) && primarySlotKey(prev) !== primarySlotKey(next)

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
  return !isSamePersistedModal(prevModal, nextModal)
}
