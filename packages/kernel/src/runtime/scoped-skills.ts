import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import {
  HelmxError,
  assertSafeSkillRelativePath,
  assertSkillId,
  expandSkillDirectoryPrefix,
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
  type SkillScopeTarget,
} from '@helmx/protocol'
import type { ProfileReader, SkillReader } from '../platform-ports.js'
import { FileNotFoundError, sameCanonicalPath } from '@helmx/env-io'
import { isSafeRelativePath } from '../shared/request-validation.js'
import {
  formatExpandedSkillDirectory,
  invalidateNodeSkillsCache,
  nodeSkillsUnavailableSection,
  readNodeSkillFileWithMeta,
  readRemoteKitFile,
  redactNodeSkillSummary,
  scanNodeSkillEntries,
  summarizeNodeSkillEntries,
  type NodeSkillScanOptions,
  type NodeSkillsHostPort,
} from './node-skills.js'

export interface ScopedSkillServiceDeps {
  readonly skills: Pick<SkillReader, 'listResolved'>
  readonly profiles: Pick<ProfileReader, 'get'>
  readonly getConversation: (conversationId: number) => ConversationSummary
  readonly executionEnv: (nodeId: string, cwd: string) => ExecutionEnv
  readonly redact: (text: string) => string
  readonly isNodeOnline: (nodeId: string) => boolean
  readonly listPlugins: () => ReadonlyArray<PluginSummary>
}

type HubSkillEntries = Awaited<ReturnType<SkillReader['listResolved']>>['entries']

function nodeOptions(hub: HubSkillEntries, nodeId: string, options?: NodeSkillScanOptions): NodeSkillScanOptions {
  return {
    ...options, shadowedIds: new Set(hub.map(({ summary }) => summary.id)),
    ...(nodeId === 'local' ? { shadowedDirectories: hub.map(({ directory }) => directory) } : {}),
  }
}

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

  get nodeSkillsHost(): NodeSkillsHostPort { return this.nodeHost }
  invalidateNodeCache(coordinate?: { nodeId?: string; cwd?: string }): void { invalidateNodeSkillsCache(this.nodeHost, coordinate) }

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
      try { registered = this.deps.isNodeOnline(nodeId) } catch (err) {
        throw new HelmxError('validation_error', `cannot verify node '${nodeId}' registration (${err instanceof HelmxError ? err.code : 'unknown'}): ${err instanceof Error ? err.message : String(err)}`, 400, { nodeId })
      }
      if (!registered) {
        throw new HelmxError('validation_error', `node '${nodeId}' is not currently registered on this Hub (unknown id or disconnected); refusing to target an arbitrary coordinate`, 400, { nodeId })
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

  private async listScope(nodeId: string, cwd: string, options?: NodeSkillScanOptions) {
    const hub = await this.deps.skills.listResolved()
    const node = await scanNodeSkillEntries(this.nodeHost, nodeId, cwd, nodeOptions(hub.entries, nodeId, options))
    return { hub, node }
  }

  private mergeCatalog(nodeId: string, cwd: string, { hub, node }: Awaited<ReturnType<ScopedSkillService['listScope']>>): ScopedSkillCatalog {
    const { skills, shadowedSkillIds, reason } = summarizeNodeSkillEntries(node, this.deps.redact)
    return {
      nodeId, ...(cwd !== '' ? { cwd } : {}),
      skills: [...hub.entries.map(({ summary }) => summary), ...skills].sort((a, b) => a.id.localeCompare(b.id)),
      shadowedNodeSkillIds: shadowedSkillIds,
      ...(hub.shadowedSkillIds.length > 0 ? { shadowedHubSkillIds: hub.shadowedSkillIds.map(this.deps.redact) } : {}),
      ...(reason !== undefined ? { nodeUnavailable: reason } : {}),
    }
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
    const catalog = this.mergeCatalog(nodeId, cwd, await this.listScope(nodeId, cwd, { restrictToCwd }))
    if (profile === undefined) return catalog
    const active = this.activePluginIds()
    return { ...catalog, skills: catalog.skills.filter((skill) => isSkillAvailable(skill, profile, active)) }
  }

  async listKitSkills(scope: KitSyncScope, conversationId?: number): Promise<Array<{
    summary: SkillSummary; directory?: string; readRemoteFile?: (path: string) => Promise<string>
  }>> {
    if (scope.nodeId === undefined && scope.conversationId === undefined && scope.cwd === undefined) {
      const caller = conversationId === undefined ? undefined : await this.getProfile(this.deps.getConversation(conversationId).profileId)
      const active = this.activePluginIds()
      return (await this.deps.skills.listResolved()).entries
        .filter(({ summary }) => caller?.restrictToCwd !== true || isSkillAvailable(summary, caller, active))
        .map(({ summary, directory }) => ({ summary, directory }))
    }
    const { nodeId, cwd = '', restrictToCwd, profile } = await this.resolveScope(scope, conversationId)
    const { hub, node } = await this.listScope(nodeId, cwd, { restrictToCwd, cacheTtlMs: 0 })
    const active = this.activePluginIds()
    return [
      ...hub.entries.map(({ summary, directory }) => ({ summary, directory })),
      ...node.entries.map(({ summary, directory }) => ({
        summary: redactNodeSkillSummary(summary, this.deps.redact),
        ...(nodeId === 'local' ? { directory } : { readRemoteFile: (path: string) => readRemoteKitFile(this.nodeHost, nodeId, cwd, directory, path) }),
      })),
    ].filter(({ summary }) => profile === undefined || isSkillAvailable(summary, profile, active))
      .sort((a, b) => a.summary.id.localeCompare(b.summary.id))
  }

  async readHubForCaller(skillId: string, path: string | undefined, conversationId: number): Promise<{ text: string }> {
    const profile = await this.getProfile(this.deps.getConversation(conversationId).profileId)
    const active = this.activePluginIds()
    return this.readResolvedSkillFile({
      skillId, nodeId: 'local', cwd: '', ...(path !== undefined ? { path } : {}),
      authorize: (skill) => {
        if (profile.restrictToCwd === true && !isSkillAvailable(skill, profile, active)) {
          throw new HelmxError('skill_not_available', `skill '${skillId}' is unavailable for profile '${profile.id}'`, 403)
        }
      },
    })
  }

  async readScoped(input: SkillScopeTarget & { skillId: string; path?: string }, callerConversationId?: number): Promise<{ text: string }> {
    const { nodeId, cwd = '', restrictToCwd, profile } = await this.resolveScope(input, callerConversationId)
    const active = this.activePluginIds()
    const { text } = await this.readResolvedSkillFile({
      skillId: input.skillId, path: input.path ?? 'SKILL.md', nodeId, cwd, restrictToCwd,
      authorize: (skill) => {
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
    const activePluginIds = this.activePluginIds()
    const nodeId = conversation.nodeId ?? 'local'
    const scope = await this.listScope(nodeId, conversation.cwd, { restrictToCwd: profile.restrictToCwd === true })
    const scoped = this.mergeCatalog(nodeId, conversation.cwd, scope)
    return {
      available: scoped.skills.filter((s) => isSkillAvailable(s, profile, activePluginIds)),
      ...(scoped.nodeUnavailable !== undefined ? { nodeUnavailable: scoped.nodeUnavailable } : {}),
    }
  }

  async loadSkillForConversation(conversationId: number, input: { skillId: string; path?: string }): Promise<{ text: string; references?: string[] }> {
    const conv = this.deps.getConversation(conversationId)
    const profile = await this.getProfile(conv.profileId)
    const activePluginIds = this.activePluginIds()
    return this.readResolvedSkillFile({
      skillId: input.skillId,
      ...(input.path !== undefined ? { path: input.path } : {}),
      nodeId: conv.nodeId,
      cwd: conv.cwd,
      restrictToCwd: profile.restrictToCwd === true,
      includeReferences: input.path === undefined || input.path === 'SKILL.md',
      authorize: (skill) => {
        if (isSkillAvailable(skill, profile, activePluginIds)) return
        throw new HelmxError('skill_not_available', `skill '${input.skillId}' is unavailable for profile '${conv.profileId}' (not whitelisted, or its managing plugin is disabled); adjust the profile skills config to use it`, 403, {
          skillId: input.skillId, profileId: conv.profileId,
          ...(skill.managedByPlugin !== undefined ? { managedByPlugin: skill.managedByPlugin } : {}),
        })
      },
    })
  }

  private async readResolvedSkillFile(params: {
    skillId: string; path?: string; nodeId: string | undefined; cwd: string
    restrictToCwd?: boolean; includeReferences?: boolean; authorize?: (skill: SkillSummary) => void
  }): Promise<{ text: string; references?: string[] }> {
    const isSkillMd = params.path === undefined || params.path === 'SKILL.md'
    const { entries: hub } = await this.deps.skills.listResolved(params.skillId)
    const hubEntry = hub.find(({ summary }) => summary.id === params.skillId)
    if (hubEntry !== undefined) {
      const hubSkill = hubEntry.summary
      params.authorize?.(hubSkill)
      if (!isSkillMd && params.path !== undefined) {
        const expanded = expandSkillDirectoryPrefix(hubSkill.references, params.path)
        if (expanded !== undefined) return { text: formatExpandedSkillDirectory(this.deps.redact(expanded.prefix), this.deps.redact(expanded.listing)) }
        if (params.path.endsWith('/')) {
          const trimmed = params.path.slice(0, -1), safeSkillId = this.deps.redact(params.skillId)
          try { assertSafeSkillRelativePath(trimmed) } catch (err) {
            throw new HelmxError('validation_error', `Invalid skill-relative path: ${this.deps.redact(err instanceof Error ? err.message : String(err))}`, 400, { skillId: safeSkillId, path: this.deps.redact(params.path) })
          }
          const safeTrimmed = this.deps.redact(trimmed)
          throw new HelmxError('not_found', `skill directory not found: ${safeSkillId}/${safeTrimmed}`, 404, { skillId: safeSkillId, path: safeTrimmed })
        }
      }
      const text = hubEntry.readFile(params.path)
      const refs = isSkillMd && params.includeReferences === true && hubSkill.references.length > 0 ? hubSkill.references : undefined
      return { text, ...(refs !== undefined ? { references: refs } : {}) }
    }
    params.authorize?.({ id: params.skillId, name: params.skillId, references: [], source: 'node' })
    return readNodeSkillFileWithMeta(this.nodeHost, params.nodeId, params.cwd, params.skillId, params.path ?? 'SKILL.md', {
      ...nodeOptions(hub, params.nodeId ?? 'local', { restrictToCwd: params.restrictToCwd === true }),
      includeReferences: isSkillMd && params.includeReferences === true,
    })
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
      const activePluginIds = this.activePluginIds()
      return (await this.readResolvedSkillFile({
        skillId, ...(normalizedPath !== undefined ? { path: normalizedPath } : {}), nodeId, cwd, restrictToCwd: profile?.restrictToCwd === true,
        authorize: (skill) => {
          if (profile !== undefined) {
            if (isSkillAvailable(skill, profile, activePluginIds)) return
            throw new HelmxError('skill_not_available', `skill '${skillId}' is unavailable for profile '${profile.id}' (not whitelisted, or its managing plugin is disabled)`, 403, {
              skillId, profileId: profile.id, ...(skill.managedByPlugin !== undefined ? { managedByPlugin: skill.managedByPlugin } : {}),
            })
          }
          if (isSkillOwnerActive(skill.managedByPlugin, activePluginIds)) return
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
  skills: Pick<SkillReader, 'readFile'>,
  scopedSkills: Pick<ScopedSkillService, 'readScoped' | 'readHubForCaller'> | undefined,
  input: SkillScopeTarget & { id: string; path?: string },
  conversationId?: number,
): Promise<{ text: string }> {
  const { id, path, ...scope } = input
  if (path !== undefined && !isSafeRelativePath(path)) throw new HelmxError('path_traversal', `skill file path out of bounds: ${id}/${path}`, 400)
  if (scope.cwd !== undefined && scope.nodeId === undefined && scope.conversationId === undefined) throw new HelmxError('validation_error', 'cwd requires an explicit nodeId', 400, { cwd: scope.cwd })
  if (scope.nodeId !== undefined || scope.conversationId !== undefined) {
    if (!scopedSkills) throw new HelmxError('unsupported', 'scoped skill reader is not available', 501)
    return scopedSkills.readScoped({ skillId: id, ...(path !== undefined ? { path } : {}), ...scope }, conversationId)
  }
  if (conversationId !== undefined && scopedSkills) {
    return scopedSkills.readHubForCaller(id, path, conversationId)
  }
  return { text: await skills.readFile(id, path) }
}
