import {
  HelmxError,
  assertSafeSkillRelativePath,
  assertSkillId,
  expandSkillDirectoryPrefix,
  errorMessageOf,
  rankSkillCandidates,
  isAbsoluteTargetPath,
  isPluginSummaryActive,
  isSkillAvailable,
  isSkillOwnerActive,
  isValidNodeId,
  pathRulesForShape,
  targetPathShape,
  type ConversationSummary,
  type HostSkillReadOptions,
  type PluginSummary,
  type Profile,
  type ScopedSkillCatalog,
  type SkillSummary,
  type SkillScanIssue,
  type SkillScopeTarget,
} from '@helmx/protocol'
import type { HubSkillCandidate, ProfileReader, SkillReader } from '../platform-ports.js'
import { FileNotFoundError, isPathWithin, sameCanonicalPath } from '@helmx/env-io'
import { isSafeRelativePath } from '../shared/request-validation.js'
import {
  formatExpandedSkillDirectory,
  nodeSkillsUnavailableSection,
  listNodeSkillReferences,
  readSelectedNodeSkill,
  readRemoteSkillSourceFile,
  redactSkillSummary,
  scanNodeSkillEntries,
  type NodeSkillEntry,
  NODE_SKILL_SCAN_CONCURRENCY,
  type NodeSkillsHostPort,
} from './node-skills.js'

export interface ScopedSkillServiceDeps extends NodeSkillsHostPort {
  readonly skills: Pick<SkillReader, 'dataSkillRoot' | 'scanDataSkills' | 'scanExternalSkills'>
  readonly profiles: Pick<ProfileReader, 'get'>
  readonly getConversation: (conversationId: number) => ConversationSummary
  readonly isNodeRegistered: (nodeId: string) => boolean
  readonly listPlugins: () => ReadonlyArray<PluginSummary>
}

interface Scope {
  nodeId: string
  cwd?: string
  restrictToCwd: boolean
  profile?: Profile
}

type Candidate = HubSkillCandidate | NodeSkillEntry
type ScanItem = Candidate | SkillScanIssue

function assertValidCwd(nodeId: string, cwd: unknown, strictMessage: boolean): string {
  if (typeof cwd !== 'string' || !isAbsoluteTargetPath(cwd)) {
    throw new HelmxError(
      'validation_error',
      strictMessage
        ? `cwd must be an absolute path in the target node's own shape (POSIX '/', Windows drive/UNC): ${String(cwd)}`
        : `cwd must be an absolute path in the target node's own shape: ${String(cwd)}`,
      400,
      { nodeId, cwd },
    )
  }
  const normalized = pathRulesForShape(targetPathShape(cwd)).normalize(cwd)
  if (normalized.split(/[\\/]/).includes('..')) {
    throw new HelmxError(
      'validation_error',
      `cwd must normalize without '..' escapes (got ${cwd} -> ${normalized})${strictMessage ? '; refusing to target an arbitrary coordinate' : ''}`,
      400,
      { nodeId, cwd },
    )
  }
  return cwd
}

export class ScopedSkillService {
  constructor(private readonly deps: ScopedSkillServiceDeps) {}

  private activePluginIds(): Set<string> {
    return new Set(this.deps.listPlugins().filter(isPluginSummaryActive).map((p) => p.id))
  }

  resolveTarget(input: { nodeId?: string; cwd?: string }): { nodeId: string; cwd?: string } {
    if (typeof input.nodeId !== 'string' || input.nodeId.trim() === '' || input.nodeId !== input.nodeId.trim()) {
      throw new HelmxError('validation_error', 'missing or invalid explicit nodeId: scoped skill access requires a non-empty target nodeId (with optional cwd)', 400)
    }
    const { nodeId, cwd } = input
    if (cwd !== undefined) assertValidCwd(nodeId, cwd, true)
    if (nodeId !== 'local') {
      let registered: boolean
      try { registered = this.deps.isNodeRegistered(nodeId) } catch (err) {
        throw new HelmxError('validation_error', `cannot verify node '${nodeId}' registration (${err instanceof HelmxError ? err.code : 'unknown'}): ${err instanceof Error ? err.message : String(err)}`, 400, { nodeId })
      }
      if (!registered) {
        throw new HelmxError('validation_error', `node '${nodeId}' is not currently registered on this Hub (unknown id); refusing to target an arbitrary coordinate`, 400, { nodeId })
      }
    }
    return cwd === undefined ? { nodeId } : { nodeId, cwd }
  }

  private async restrictTarget(target: { nodeId: string; cwd?: string }, conversationId: number | undefined) {
    if (conversationId === undefined) return { ...target, restrictToCwd: false, profile: undefined }
    const conv = this.deps.getConversation(conversationId)
    const profile = await this.getProfile(conv.profileId)
    if (profile.restrictToCwd !== true) return { ...target, restrictToCwd: false, profile: undefined }
    const normalized = (path: string) => {
      const shape = targetPathShape(path)
      const rules = pathRulesForShape(shape)
      const value = rules.normalize(path)
      return rules.dirname(value) === value ? value : value.replace(shape === 'win32' ? /\\$/ : /\/$/, '')
    }
    if (target.nodeId !== (conv.nodeId ?? 'local') || (target.cwd !== undefined && !sameCanonicalPath(normalized(target.cwd), normalized(conv.cwd)))) {
      throw new HelmxError('path_outside_workspace', 'scoped skill access requires the node and cwd of the restricted conversation', 403, { conversationId })
    }
    // Use the conversation's cwd as the authority for discovery even when the caller supplied an equivalent spelling.
    return { nodeId: target.nodeId, ...(target.cwd !== undefined ? { cwd: conv.cwd } : {}), restrictToCwd: true, profile }
  }

  private async getProfile(profileId: string): Promise<Profile> {
    const profile = await this.deps.profiles.get(profileId)
    if (profile === undefined) throw new HelmxError('profile_not_found', `conversation-bound profile '${profileId}' does not exist`, 500, { profileId })
    return profile
  }

  private async listScope({ nodeId, cwd = '', restrictToCwd }: Scope, skillId?: string) {
    const local = nodeId === 'local'
    let hubDataRoot: string | undefined
    // A failed root probe is reported by the authoritative data scan below.
    if (local) try { hubDataRoot = this.deps.skills.dataSkillRoot() } catch { /* reported below */ }
    const node = await scanNodeSkillEntries(this.deps, nodeId, cwd, { restrictToCwd, ...(skillId !== undefined ? { skillId } : {}), ...(hubDataRoot ? { hubDataRoot } : {}) })
    const active = this.activePluginIds()
    const hub = this.deps.skills.scanDataSkills((owner) => isSkillOwnerActive(owner, active))
    const blocked = (directory: string) => hub.blockedDirectories.some((dir) => isPathWithin(directory, dir))
    const dataRoot = hub.root
    let scannedData = false
    const nodeCandidates = node.items.flatMap((item): ScanItem[] => {
      if ('reuseHubData' in item) {
        const { kind, path: rootPath, sourceRoot = rootPath, realRoot } = item.reuseHubData
        if (dataRoot === undefined || !sameCanonicalPath(realRoot, dataRoot)) {
          return [{ message: 'Hub skill root changed during discovery', error: { code: 'skill_discovery_failed', status: 502 } }]
        }
        scannedData = true
        const rules = pathRulesForShape(targetPathShape(sourceRoot))
        return hub.custom.map((entry) => {
          if (!('summary' in entry)) return entry
          const path = rules.join(sourceRoot, entry.summary.id)
          return { ...entry, summary: { ...entry.summary, source: 'data', sourceRoot, origin: {
            kind, nodeId, path,
            ...(!sameCanonicalPath(isAbsoluteTargetPath(sourceRoot) ? sourceRoot : rootPath, realRoot) ? { resolvedDirectory: entry.directory } : {}),
          } } }
        })
      }
      return local && 'directory' in item && blocked(item.directory) ? [] : [item]
    })
    const shared = this.deps.skills.scanExternalSkills([
      ...(local ? node.roots : []), ...(hub.root !== undefined ? [hub.root] : []),
    ]).filter((item) => !('directory' in item) || !blocked(item.directory))
    const items = [...hub.managed, ...nodeCandidates, ...(scannedData ? [] : hub.custom), ...shared]
    const candidates = items.filter((item): item is Candidate => 'summary' in item && !hub.unavailableManagedIds.has(item.summary.id))
    return { items, active, inactive: hub.inactive, ...rankSkillCandidates(candidates) }
  }

  private async visibleScope(scope: Scope, surface: 'catalog' | 'sources') {
    const { nodeId, cwd = '', profile } = scope
    const { items, active, winners, shadows } = await this.listScope(scope)
    // A partial scan can hide a skill or select another bundle. Catalogs instead expose diagnostics.
    if (surface === 'sources') this.assertDiscovery(items)
    const issues = items.filter((item): item is SkillScanIssue => 'message' in item)
    const visible = [...winners.values()]
      .filter(({ summary }) => !profile || isSkillAvailable(summary, profile, active))
      .sort((a, b) => a.summary.id.localeCompare(b.summary.id))
    const summarize = async (candidate: Candidate): Promise<SkillSummary> => {
      const { summary } = candidate
      let references: string[] = []
      try {
        if ('listReferences' in candidate) references = candidate.listReferences()
        else {
          const indexed = await listNodeSkillReferences(this.deps, nodeId, cwd, candidate)
          references = indexed.references
          if (indexed.truncated) issues.push({ message: `节点技能 ${summary.id} 的引用列表超过上限` })
        }
      } catch (err) {
        if (surface === 'sources') throw err
        issues.push({ message: errorMessageOf(err), error: { code: 'skill_read_failed', status: 502 } })
      }
      const shadowed = shadows.get(summary.id)
      return { ...summary, references, ...(shadowed ? { shadowed } : {}) }
    }
    return { visible, shadows, summarize, issues }
  }

  private async catalog(scope: Scope): Promise<ScopedSkillCatalog> {
    const { nodeId, cwd = '' } = scope
    const { visible, shadows, summarize, issues } = await this.visibleScope(scope, 'catalog')
    const redact = this.deps.redact
    const skills: SkillSummary[] = []
    for (let start = 0; start < visible.length; start += NODE_SKILL_SCAN_CONCURRENCY) {
      const batch = visible.slice(start, start + NODE_SKILL_SCAN_CONCURRENCY)
      skills.push(...await Promise.all(batch.map(async (entry) => redactSkillSummary(await summarize(entry), redact))))
    }
    const visibleIds = new Set(visible.map(({ summary }) => summary.id))
    const shadowedIds = (node: boolean) => [...shadows].filter(([id, origins]) => visibleIds.has(id) &&
      origins.some(({ kind }) => (kind === 'project' || kind === 'machine') === node)).map(([id]) => redact(id)).sort()
    const diagnostics = [...new Set(issues.map(({ message }) => redact(message)))].sort()
    const errors = [...new Set(issues.filter(({ error }) => error !== undefined).map(({ message }) => redact(message)))].sort()
    const shadowedHubSkillIds = shadowedIds(false)
    return {
      nodeId: redact(nodeId), ...(cwd !== '' ? { cwd: redact(cwd) } : {}), skills, shadowedNodeSkillIds: shadowedIds(true),
      ...(shadowedHubSkillIds.length > 0 ? { shadowedHubSkillIds } : {}),
      ...(diagnostics.length > 0 ? { diagnostics } : {}),
      ...(errors.length > 0 ? { nodeUnavailable: errors.join('；') } : {}),
    }
  }

  async listHub(): Promise<SkillSummary[]> {
    const { skills, nodeUnavailable } = await this.catalog({ nodeId: 'local', restrictToCwd: false })
    if (nodeUnavailable !== undefined) throw new HelmxError('skill_discovery_failed', nodeUnavailable, 502)
    return skills
  }

  private async resolveScope(input: SkillScopeTarget, callerConversationId?: number) {
    if (input.conversationId === undefined) {
      const target = this.resolveTarget(input)
      return this.restrictTarget(target, callerConversationId)
    }
    if (input.nodeId !== undefined || input.cwd !== undefined) {
      throw new HelmxError('validation_error', 'conversationId is mutually exclusive with nodeId and cwd', 400)
    }
    if (callerConversationId !== undefined && callerConversationId !== input.conversationId) {
      const caller = this.deps.getConversation(callerConversationId)
      if ((await this.getProfile(caller.profileId)).restrictToCwd === true) {
        throw new HelmxError('path_outside_workspace', 'scoped skill access cannot select another conversation from a restricted conversation', 403)
      }
    }
    const conversation = this.deps.getConversation(input.conversationId)
    const profile = await this.getProfile(conversation.profileId)
    return { nodeId: conversation.nodeId ?? 'local', cwd: conversation.cwd, restrictToCwd: profile.restrictToCwd === true, profile }
  }

  async listCatalog(input: SkillScopeTarget, callerConversationId?: number): Promise<ScopedSkillCatalog> {
    return this.catalog(await this.resolveScope(input, callerConversationId))
  }

  private async hubScope(caller?: number): Promise<Scope> {
    const profile = caller === undefined ? undefined : await this.getProfile(this.deps.getConversation(caller).profileId)
    return { nodeId: 'local', restrictToCwd: false, profile: profile?.restrictToCwd === true ? profile : undefined }
  }

  async listSkillSources(scope: SkillScopeTarget, conversationId?: number): Promise<Array<{
    summary: SkillSummary; directory?: string; readRemoteFile?: (path: string) => Promise<string>
  }>> {
    const unscoped = scope.nodeId === undefined && scope.conversationId === undefined && scope.cwd === undefined
    const target = unscoped ? await this.hubScope(conversationId) : await this.resolveScope(scope, conversationId)
    const { nodeId, cwd = '' } = target
    const { visible, summarize } = await this.visibleScope(target, 'sources')
    return Promise.all(visible.map(async (candidate) => {
      const { directory } = candidate
      const summary = await summarize(candidate)
      if ('readFile' in candidate || nodeId === 'local') return { summary, directory }
      return { summary, readRemoteFile: (path: string) => readRemoteSkillSourceFile(this.deps, nodeId, cwd, directory, path) }
    }))
  }

  async readHubForCaller(skillId: string, path: string | undefined, conversationId?: number): Promise<{ text: string }> {
    return this.readResolvedSkillFile(await this.hubScope(conversationId), { skillId, path }, 'scoped')
  }

  async readScoped(input: SkillScopeTarget & { skillId: string; path?: string }, callerConversationId?: number): Promise<{ text: string }> {
    return this.readResolvedSkillFile(await this.resolveScope(input, callerConversationId), input, 'scoped')
  }

  async listAvailableForConversation(
    profileId: string, conversation: { nodeId?: string; cwd: string }, prefetchedProfile?: Promise<Profile | undefined>,
  ): Promise<{ available: SkillSummary[]; nodeUnavailable?: string }> {
    const profile = await (prefetchedProfile ?? this.deps.profiles.get(profileId))
    if (profile === undefined) {
      throw new HelmxError('profile_not_found', `conversation-bound profile '${profileId}' does not exist (the skill catalog cannot be filtered by Profile)`, 500, { profileId })
    }
    const nodeId = conversation.nodeId ?? 'local'
    const scoped = await this.catalog({ nodeId, cwd: conversation.cwd, restrictToCwd: profile.restrictToCwd === true, profile })
    return {
      available: scoped.skills,
      ...(scoped.nodeUnavailable !== undefined ? { nodeUnavailable: scoped.nodeUnavailable } : {}),
    }
  }

  async loadSkillForConversation(conversationId: number, input: { skillId: string; path?: string }): Promise<{ text: string; references?: string[] }> {
    return this.readResolvedSkillFile(await this.resolveScope({ conversationId }), input, 'load')
  }

  private assertDiscovery(items: readonly ScanItem[], skillId?: string, winner?: Candidate): void {
    const end = winner === undefined ? items.length : items.indexOf(winner) + 1
    const preceding = items.slice(0, end)
    const failures = preceding.filter((item): item is SkillScanIssue => 'message' in item && item.error !== undefined)
    if (failures.length === 0) return
    const relevantIds = new Set(skillId === undefined ? [] : [skillId])
    const relevantDirectories = new Set<string>()
    const relevantNodes = new Set<string>()
    const directoryKey = (nodeId: string, directory: string) =>
      `${nodeId}\0${targetPathShape(directory) === 'win32' ? directory.toLowerCase() : directory}`
    if (skillId !== undefined) {
      // A failing claim can free a directory for a different ID when another source aliases it.
      let previousSize: number
      do {
        previousSize = relevantIds.size + relevantDirectories.size
        for (const item of preceding) {
          if (!('summary' in item)) continue
          const { id, origin } = item.summary
          const nodeId = origin?.nodeId ?? 'local'
          const key = directoryKey(nodeId, item.directory)
          if (!relevantIds.has(id) && !relevantDirectories.has(key)) continue
          relevantIds.add(id)
          relevantDirectories.add(key)
          relevantNodes.add(nodeId)
        }
      } while (previousSize !== relevantIds.size + relevantDirectories.size)
    }
    for (const issue of failures) {
      const { error, location } = issue
      if (error === undefined) continue
      if (skillId === undefined || issue.skillId === undefined || relevantIds.has(issue.skillId) ||
        (location !== undefined && (location.directory === undefined ? relevantNodes.has(location.nodeId)
          : relevantDirectories.has(directoryKey(location.nodeId, location.directory))))) {
        throw new HelmxError(error.code, this.deps.redact(issue.message), error.status)
      }
    }
  }

  private async readResolvedSkillFile(
    scope: Scope, input: { skillId: string; path?: string }, surface: 'load' | 'host' | 'scoped',
  ): Promise<{ text: string; references?: string[] }> {
    const { nodeId, cwd = '', profile } = scope
    const { skillId } = input
    const path = input.path ?? 'SKILL.md'
    const includeReferences = surface === 'load' && path === 'SKILL.md'
    const redact = this.deps.redact
    const safeId = redact(skillId), safePath = redact(path)
    const details = { skillId: safeId, path: safePath, nodeId }
    try { assertSkillId(skillId); assertSafeSkillRelativePath(path.endsWith('/') ? path.slice(0, -1) : path) } catch (err) {
      throw new HelmxError('validation_error', redact(errorMessageOf(err)), 400, details)
    }
    const { items, active, winners, inactive } = await this.listScope(scope, skillId)
    const entry = winners.get(skillId)
    const skill = entry?.summary ?? { id: skillId, name: skillId, references: [] }
    const owner = skill.managedByPlugin
    const ownerInfo = owner === undefined ? {} : { managedByPlugin: owner }
    if (profile && !isSkillAvailable(skill, profile, active)) {
      const message = `skill '${skillId}' is unavailable for profile '${profile.id}'`
      if (surface === 'scoped') throw new HelmxError('skill_not_available', message, 403)
      const hint = surface === 'load' ? '; adjust the profile skills config to use it' : ''
      throw new HelmxError('skill_not_available', `${message} (not whitelisted, or its managing plugin is disabled)${hint}`, 403,
        { skillId, profileId: profile.id, ...ownerInfo })
    }
    if (!profile && surface === 'host' && !isSkillOwnerActive(owner, active)) {
      throw new HelmxError('skill_not_available', `skill '${skillId}' is unavailable because its managing plugin '${owner ?? 'unknown'}' is disabled`, 403, { skillId, ...ownerInfo })
    }
    this.assertDiscovery(items, skillId, entry)
    const missing = () => new HelmxError('not_found', `skill file not found: ${safeId}/${safePath}`, 404, details)
    if (entry === undefined) {
      const owner = inactive.get(skillId)
      if (owner !== undefined) throw new HelmxError('skill_not_available', `skill '${safeId}' is unavailable because its managing plugin '${redact(owner)}' is disabled`, 403, details)
      throw missing()
    }
    if (!('readFile' in entry)) return readSelectedNodeSkill(this.deps, nodeId, cwd, entry, path, includeReferences)
    if (path === 'SKILL.md') {
      const references = includeReferences === true ? entry.listReferences() : []
      return { text: entry.text, ...(references.length > 0 ? { references } : {}) }
    }
    const expanded = expandSkillDirectoryPrefix(entry.listReferences(), path)
    if (expanded !== undefined) return { text: formatExpandedSkillDirectory(redact(expanded.prefix), redact(expanded.listing)) }
    if (path.endsWith('/')) throw missing()
    try { return { text: entry.readFile(path) } } catch (err) {
      if (err instanceof FileNotFoundError) throw missing()
      throw err
    }
  }

  async readForHost(skillId: string, path?: string, options?: HostSkillReadOptions): Promise<string> {
    if (typeof skillId !== 'string') throw new HelmxError('validation_error', 'skillId must be a non-empty string', 400)
    try { assertSkillId(skillId) } catch (err) {
      throw new HelmxError('validation_error', `Invalid skill id: ${err instanceof Error ? err.message : String(err)}`, 400, { skillId })
    }
    let normalizedPath: string | undefined
    if (path !== undefined) {
      if (typeof path !== 'string') throw new HelmxError('validation_error', 'skill file path must be a string', 400, { skillId })
      try { normalizedPath = assertSafeSkillRelativePath(path) } catch (err) {
        throw new HelmxError('validation_error', `Invalid skill-relative path: ${err instanceof Error ? err.message : String(err)}`, 400, { skillId, path })
      }
    }
    if (options !== undefined && (options === null || typeof options !== 'object' || Array.isArray(options))) {
      throw new HelmxError('validation_error', 'skill read options must be a plain object', 400)
    }
    const effectivePath = normalizedPath ?? 'SKILL.md'
    try {
      if (options?.conversationId !== undefined) {
        if (options.nodeId !== undefined || options.cwd !== undefined || options.profileId !== undefined) {
          throw new HelmxError('validation_error', 'conversationId is mutually exclusive with nodeId, cwd, and profileId', 400, {
            conversationId: options.conversationId, nodeId: options.nodeId, cwd: options.cwd, profileId: options.profileId,
          })
        }
        if (!Number.isSafeInteger(options.conversationId) || options.conversationId < 1) {
          throw new HelmxError('validation_error', `conversationId must be a positive integer (got ${String(options.conversationId)})`, 400, { conversationId: options.conversationId })
        }
        return (await this.loadSkillForConversation(options.conversationId, { skillId, ...(normalizedPath !== undefined ? { path: normalizedPath } : {}) })).text
      }
      let nodeId = 'local'
      if (options?.nodeId !== undefined) {
        if (!isValidNodeId(options.nodeId)) throw new HelmxError('validation_error', `Invalid nodeId: ${String(options.nodeId)}`, 400, { nodeId: options.nodeId })
        nodeId = options.nodeId
      }
      const cwd = options?.cwd !== undefined ? assertValidCwd(nodeId, options.cwd, false) : ''
      let profile: Profile | undefined
      if (options?.profileId !== undefined) {
        if (typeof options.profileId !== 'string' || options.profileId.trim() === '') {
          throw new HelmxError('validation_error', 'profileId must be a non-empty string', 400, { profileId: options.profileId })
        }
        const trimmed = options.profileId.trim()
        profile = await this.deps.profiles.get(trimmed)
        if (!profile) throw new HelmxError('profile_not_found', `profile '${trimmed}' does not exist`, 404, { profileId: trimmed })
      }
      const scope = { nodeId, cwd, profile, restrictToCwd: profile?.restrictToCwd === true }
      return (await this.readResolvedSkillFile(scope, { skillId, path: effectivePath }, 'host')).text
    } catch (err) {
      if (err instanceof HelmxError) throw err
      if (err instanceof FileNotFoundError) throw new HelmxError('not_found', `skill file not found: ${skillId}/${effectivePath}`, 404, { skillId, path: effectivePath })
      if (err instanceof Error) {
        const errno = (err as NodeJS.ErrnoException).code
        if (typeof errno === 'string' && errno !== '') {
          throw new HelmxError('io_error', `failed to read skill file ${skillId}/${effectivePath} (${errno}): ${err.message}`, 500, { skillId, path: effectivePath, code: errno })
        }
        throw new HelmxError('validation_error', err.message, 400, { skillId, path: effectivePath })
      }
      throw err
    }
  }
}

export { nodeSkillsUnavailableSection }

export async function readSkillForOperation(
  scopedSkills: Pick<ScopedSkillService, 'readScoped' | 'readHubForCaller'>,
  input: SkillScopeTarget & { id: string; path?: string },
  conversationId?: number,
): Promise<{ text: string }> {
  const { id, path, ...scope } = input
  if (path !== undefined && !isSafeRelativePath(path)) throw new HelmxError('path_traversal', `skill file path out of bounds: ${id}/${path}`, 400)
  if (scope.cwd !== undefined && scope.nodeId === undefined && scope.conversationId === undefined) throw new HelmxError('validation_error', 'cwd requires an explicit nodeId', 400, { cwd: scope.cwd })
  if (scope.nodeId !== undefined || scope.conversationId !== undefined) {
    return scopedSkills.readScoped({ skillId: id, ...(path !== undefined ? { path } : {}), ...scope }, conversationId)
  }
  return scopedSkills.readHubForCaller(id, path, conversationId)
}
