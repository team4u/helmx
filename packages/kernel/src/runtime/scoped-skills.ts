import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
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
  type KitSyncScope,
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
  readRemoteKitFile,
  redactSkillSummary,
  scanNodeSkillEntries,
  type NodeSkillEntry,
  NODE_SKILL_SCAN_CONCURRENCY,
  type NodeSkillsHostPort,
} from './node-skills.js'

export interface ScopedSkillServiceDeps {
  readonly skills: Pick<SkillReader, 'dataSkillRoot' | 'scanDataSkills' | 'scanExternalSkills'>
  readonly profiles: Pick<ProfileReader, 'get'>
  readonly getConversation: (conversationId: number) => ConversationSummary
  readonly executionEnv: (nodeId: string, cwd: string) => ExecutionEnv
  readonly redact: (text: string) => string
  readonly isNodeRegistered: (nodeId: string) => boolean
  readonly isNodeOnline: (nodeId: string) => boolean
  readonly listPlugins: () => ReadonlyArray<PluginSummary>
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
  private readonly nodeHost: NodeSkillsHostPort

  constructor(private readonly deps: ScopedSkillServiceDeps) {
    this.nodeHost = {
      executionEnv: (nodeId, cwd) => this.deps.executionEnv(nodeId, cwd),
      redact: (text) => this.deps.redact(text),
      nodeIpc: { isOnline: (nodeId) => this.deps.isNodeOnline(nodeId) },
    }
  }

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

  private async listScope(nodeId: string, cwd: string, restrictToCwd: boolean, skillId?: string) {
    const local = nodeId === 'local'
    let hubDataRoot: string | undefined
    // A failed root probe is reported by the authoritative data scan below.
    if (local) try { hubDataRoot = this.deps.skills.dataSkillRoot() } catch { /* reported below */ }
    const node = await scanNodeSkillEntries(this.nodeHost, nodeId, cwd, { restrictToCwd, ...(skillId !== undefined ? { skillId } : {}), ...(hubDataRoot ? { hubDataRoot } : {}) })
    const active = this.activePluginIds()
    const hub = this.deps.skills.scanDataSkills((owner) => isSkillOwnerActive(owner, active))
    const blocked = (directory: string) => hub.blockedDirectories.some((dir) => isPathWithin(directory, dir))
    const dataRoot = hub.root
    const scannedData = dataRoot !== undefined && node.items.some((item) => 'reuseHubData' in item && sameCanonicalPath(item.reuseHubData.realRoot, dataRoot))
    const nodeCandidates = node.items.flatMap((item): ScanItem[] => {
      if ('reuseHubData' in item) {
        const { kind, path: rootPath, sourceRoot = rootPath, realRoot } = item.reuseHubData
        if (hub.root === undefined || !sameCanonicalPath(realRoot, hub.root)) {
          return [{ message: 'Hub skill root changed during discovery', error: { code: 'skill_discovery_failed', status: 502 } }]
        }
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

  private async summarize(candidate: Candidate, nodeId: string, cwd: string): Promise<{ references: string[]; truncated?: boolean }> {
    return 'listReferences' in candidate ? { references: candidate.listReferences() }
      : listNodeSkillReferences(this.nodeHost, nodeId, cwd, candidate)
  }

  private async catalog(nodeId: string, cwd: string, restrictToCwd: boolean, profile?: Profile): Promise<ScopedSkillCatalog> {
    const { items, active, winners, shadows } = await this.listScope(nodeId, cwd, restrictToCwd)
    const redact = this.deps.redact
    const issues = items.filter((item): item is SkillScanIssue => 'message' in item)
    const visible = [...winners.values()].filter(({ summary }) => profile === undefined || isSkillAvailable(summary, profile, active))
    const skills: SkillSummary[] = []
    visible.sort((a, b) => a.summary.id.localeCompare(b.summary.id))
    for (let start = 0; start < visible.length; start += NODE_SKILL_SCAN_CONCURRENCY) {
      const batch = visible.slice(start, start + NODE_SKILL_SCAN_CONCURRENCY)
      skills.push(...await Promise.all(batch.map(async (candidate) => {
        const { summary } = candidate
        let references: string[] = []
        try {
          const indexed = await this.summarize(candidate, nodeId, cwd)
          references = indexed.references
          if (indexed.truncated) issues.push({ message: `节点技能 ${summary.id} 的引用列表超过上限` })
        } catch (err) { issues.push({ message: errorMessageOf(err), error: { code: 'skill_read_failed', status: 502 } }) }
        return redactSkillSummary({ ...summary, references, ...(shadows.has(summary.id) ? { shadowed: shadows.get(summary.id)! } : {}) }, redact)
      })))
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
    const { skills, nodeUnavailable } = await this.catalog('local', '', false)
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
    const { nodeId, cwd = '', restrictToCwd, profile } = await this.resolveScope(input, callerConversationId)
    return this.catalog(nodeId, cwd, restrictToCwd, profile)
  }

  async listKitSkills(scope: KitSyncScope, conversationId?: number): Promise<Array<{
    summary: SkillSummary; directory?: string; readRemoteFile?: (path: string) => Promise<string>
  }>> {
    const unscoped = scope.nodeId === undefined && scope.conversationId === undefined && scope.cwd === undefined
    const caller = unscoped && conversationId !== undefined ? await this.getProfile(this.deps.getConversation(conversationId).profileId) : undefined
    const target = unscoped ? { nodeId: 'local', cwd: '', restrictToCwd: false, profile: caller?.restrictToCwd === true ? caller : undefined }
      : await this.resolveScope(scope, conversationId)
    const { nodeId, cwd = '', restrictToCwd, profile } = target
    const { items, active, winners, shadows } = await this.listScope(nodeId, cwd, restrictToCwd)
    // A partial scan can hide a kit or pick a different bundle for the same ID.
    this.assertDiscovery(items)
    const eligible = [...winners.values()].filter(({ summary }) => profile === undefined || isSkillAvailable(summary, profile, active))
    return Promise.all(eligible.sort((a, b) => a.summary.id.localeCompare(b.summary.id)).map(async (candidate) => {
      const { summary, directory } = candidate
      const { references } = await this.summarize(candidate, nodeId, cwd)
      return {
        summary: { ...summary, references, ...(shadows.has(summary.id) ? { shadowed: shadows.get(summary.id)! } : {}) },
        ...('readFile' in candidate || nodeId === 'local' ? { directory }
          : { readRemoteFile: (path: string) => readRemoteKitFile(this.nodeHost, nodeId, cwd, directory, path) }),
      }
    }))
  }

  async readHubForCaller(skillId: string, path: string | undefined, conversationId?: number): Promise<{ text: string }> {
    const profile = conversationId !== undefined ? await this.getProfile(this.deps.getConversation(conversationId).profileId) : undefined
    return this.readResolvedSkillFile({
      skillId, nodeId: 'local', cwd: '', ...(path !== undefined ? { path } : {}),
      authorize: (skill, active) => {
        if (profile?.restrictToCwd === true && !isSkillAvailable(skill, profile, active)) {
          throw new HelmxError('skill_not_available', `skill '${skillId}' is unavailable for profile '${profile.id}'`, 403)
        }
      },
    })
  }

  async readScoped(input: SkillScopeTarget & { skillId: string; path?: string }, callerConversationId?: number): Promise<{ text: string }> {
    const { nodeId, cwd = '', restrictToCwd, profile } = await this.resolveScope(input, callerConversationId)
    const { text } = await this.readResolvedSkillFile({
      skillId: input.skillId, path: input.path ?? 'SKILL.md', nodeId, cwd, restrictToCwd,
      authorize: (skill, active) => {
        if (profile !== undefined && !isSkillAvailable(skill, profile, active)) {
          throw new HelmxError('skill_not_available', `skill '${input.skillId}' is unavailable for profile '${profile.id}'`, 403)
        }
      },
    })
    return { text }
  }

  async listAvailableForConversation(
    profileId: string, conversation: { nodeId?: string; cwd: string }, prefetchedProfile?: Promise<Profile | undefined>,
  ): Promise<{ available: SkillSummary[]; nodeUnavailable?: string }> {
    const profile = await (prefetchedProfile ?? this.deps.profiles.get(profileId))
    if (profile === undefined) {
      throw new HelmxError('profile_not_found', `conversation-bound profile '${profileId}' does not exist (the skill catalog cannot be filtered by Profile)`, 500, { profileId })
    }
    const nodeId = conversation.nodeId ?? 'local'
    const scoped = await this.catalog(nodeId, conversation.cwd, profile.restrictToCwd === true, profile)
    return {
      available: scoped.skills,
      ...(scoped.nodeUnavailable !== undefined ? { nodeUnavailable: scoped.nodeUnavailable } : {}),
    }
  }

  async loadSkillForConversation(conversationId: number, input: { skillId: string; path?: string }): Promise<{ text: string; references?: string[] }> {
    const conv = this.deps.getConversation(conversationId)
    const profile = await this.getProfile(conv.profileId)
    return this.readResolvedSkillFile({
      skillId: input.skillId,
      ...(input.path !== undefined ? { path: input.path } : {}),
      nodeId: conv.nodeId,
      cwd: conv.cwd,
      restrictToCwd: profile.restrictToCwd === true,
      includeReferences: input.path === undefined || input.path === 'SKILL.md',
      authorize: (skill, active) => {
        if (isSkillAvailable(skill, profile, active)) return
        throw new HelmxError('skill_not_available', `skill '${input.skillId}' is unavailable for profile '${conv.profileId}' (not whitelisted, or its managing plugin is disabled); adjust the profile skills config to use it`, 403, {
          skillId: input.skillId, profileId: conv.profileId,
          ...(skill.managedByPlugin !== undefined ? { managedByPlugin: skill.managedByPlugin } : {}),
        })
      },
    })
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

  private async readResolvedSkillFile(params: {
    skillId: string; path?: string; nodeId: string | undefined; cwd: string
    restrictToCwd?: boolean; includeReferences?: boolean; authorize?: (skill: SkillSummary, active: ReadonlySet<string>) => void
  }): Promise<{ text: string; references?: string[] }> {
    const { skillId, cwd } = params
    const nodeId = params.nodeId ?? 'local'
    const path = params.path ?? 'SKILL.md'
    const redact = this.deps.redact
    const safeId = redact(skillId), safePath = redact(path)
    const details = { skillId: safeId, path: safePath, nodeId }
    try { assertSkillId(skillId); assertSafeSkillRelativePath(path.endsWith('/') ? path.slice(0, -1) : path) } catch (err) {
      throw new HelmxError('validation_error', redact(errorMessageOf(err)), 400, details)
    }
    const { items, active, winners, inactive } = await this.listScope(nodeId, cwd, params.restrictToCwd === true, skillId)
    const entry = winners.get(skillId)
    params.authorize?.(entry?.summary ?? { id: skillId, name: skillId, references: [] }, active)
    this.assertDiscovery(items, skillId, entry)
    const missing = () => new HelmxError('not_found', `skill file not found: ${safeId}/${safePath}`, 404, details)
    if (entry === undefined) {
      const owner = inactive.get(skillId)
      if (owner !== undefined) throw new HelmxError('skill_not_available', `skill '${safeId}' is unavailable because its managing plugin '${redact(owner)}' is disabled`, 403, details)
      throw missing()
    }
    if (!('readFile' in entry)) return readSelectedNodeSkill(this.nodeHost, nodeId, cwd, entry, path, params.includeReferences)
    if (path === 'SKILL.md') {
      const references = params.includeReferences === true ? entry.listReferences() : []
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
      return (await this.readResolvedSkillFile({
        skillId, ...(normalizedPath !== undefined ? { path: normalizedPath } : {}), nodeId, cwd, restrictToCwd: profile?.restrictToCwd === true,
        authorize: (skill, active) => {
          if (profile !== undefined) {
            if (isSkillAvailable(skill, profile, active)) return
            throw new HelmxError('skill_not_available', `skill '${skillId}' is unavailable for profile '${profile.id}' (not whitelisted, or its managing plugin is disabled)`, 403, {
              skillId, profileId: profile.id, ...(skill.managedByPlugin !== undefined ? { managedByPlugin: skill.managedByPlugin } : {}),
            })
          }
          if (isSkillOwnerActive(skill.managedByPlugin, active)) return
          throw new HelmxError('skill_not_available', `skill '${skillId}' is unavailable because its managing plugin '${skill.managedByPlugin ?? 'unknown'}' is disabled`, 403, {
            skillId, ...(skill.managedByPlugin !== undefined ? { managedByPlugin: skill.managedByPlugin } : {}),
          })
        },
      })).text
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
