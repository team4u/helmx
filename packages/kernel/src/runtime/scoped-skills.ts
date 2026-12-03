/**
 * Coordinate-scoped skill discovery and live reading (`Hub` + `node` + optional workspace `cwd`).
 *
 * Keeps the platform skill store (`@helmx/platform` SkillService, reached through the `SkillReader` port)
 * pure local filesystem IO while composing it with `EnvFabric` here in `runtime/`.
 */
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
  type PluginSummary,
  type Profile,
  type ScopedSkillCatalog,
  type SkillSummary,
} from '@helmx/protocol'
import type { ProfileReader, SkillReader } from '../platform-ports.js'
import { FileNotFoundError } from '@helmx/env-io'
import { isSafeRelativePath } from '../shared/request-validation.js'
import {
  formatExpandedSkillDirectory,
  invalidateNodeSkillsCache,
  nodeSkillsUnavailableSection,
  readNodeSkillFileWithMeta,
  scanNodeSkills,
  type NodeSkillScanOptions,
  type NodeSkillsHostPort,
} from './node-skills.js'

export interface HubSkillsPort {
  list(): Promise<SkillSummary[]>
}

export async function listScopedSkills(
  skills: HubSkillsPort,
  host: NodeSkillsHostPort,
  nodeIdInput: string | undefined,
  cwd = '',
  options?: NodeSkillScanOptions,
): Promise<ScopedSkillCatalog> {
  const hub = await skills.list()
  const byId = new Map(hub.map((skill) => [skill.id, skill]))
  const hubIds = new Set(byId.keys())
  const effectiveShadowedIds =
    options?.shadowedIds !== undefined ? new Set([...options.shadowedIds, ...hubIds]) : hubIds
  const scan = await scanNodeSkills(host, nodeIdInput, cwd, {
    ...options,
    shadowedIds: effectiveShadowedIds,
  })
  const shadowedSet = new Set<string>(scan.shadowedSkillIds ?? [])
  const nodeSkills = scan.kind === 'ok' ? scan.skills : (scan.skills ?? [])
  for (const skill of nodeSkills) {
    if (byId.has(skill.id)) shadowedSet.add(skill.id)
    else byId.set(skill.id, skill)
  }
  const shadowedNodeSkillIds = [...shadowedSet].sort((a, b) => a.localeCompare(b))
  const merged = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id))
  return {
    nodeId: nodeIdInput ?? 'local',
    ...(cwd !== '' ? { cwd } : {}),
    skills: merged,
    shadowedNodeSkillIds,
    ...(scan.kind === 'unavailable' ? { nodeUnavailable: scan.reason } : {}),
  }
}

export interface ScopedSkillServiceDeps {
  readonly skills: Pick<SkillReader, 'list' | 'readFile'> & Partial<Pick<SkillReader, 'get'>>
  readonly profiles: Pick<ProfileReader, 'get'>
  readonly getConversation: (conversationId: number) => ConversationSummary
  readonly executionEnv: (nodeId: string, cwd: string) => ExecutionEnv
  readonly redact: (text: string) => string
  readonly isNodeOnline: (nodeId: string) => boolean
  readonly listPlugins: () => ReadonlyArray<PluginSummary>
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

  get nodeSkillsHost(): NodeSkillsHostPort {
    return this.nodeHost
  }

  invalidateNodeCache(coordinate?: { nodeId?: string; cwd?: string }): void {
    invalidateNodeSkillsCache(this.nodeHost, coordinate)
  }

  /**
   * Input boundary for explicit coordinate-scoped skill reads (`core:skills.catalog` / `core:skills.read`):
   * requires a non-empty, untrimmed-safe registered `nodeId` and validates optional `cwd` lexically without `..`.
   */
  resolveTarget(input: { nodeId?: string; cwd?: string }): { nodeId: string; cwd?: string } {
    if (typeof input.nodeId !== 'string' || input.nodeId.trim() === '' || input.nodeId !== input.nodeId.trim()) {
      throw new HelmxError(
        'validation_error',
        'missing or invalid explicit nodeId: scoped skill access requires a non-empty target nodeId (with optional cwd)',
        400,
      )
    }
    const { nodeId, cwd } = input
    if (cwd !== undefined) {
      if (!isAbsoluteTargetPath(cwd)) {
        throw new HelmxError(
          'validation_error',
          `cwd must be an absolute path in the target node's own shape (POSIX '/', Windows drive/UNC): ${cwd}`,
          400,
          { nodeId, cwd },
        )
      }
      const normalized = pathRulesForShape(targetPathShape(cwd)).normalize(cwd)
      if (normalized.split(/[\\/]/).includes('..')) {
        throw new HelmxError(
          'validation_error',
          `cwd must normalize without '..' escapes (got ${cwd} -> ${normalized}); refusing to target an arbitrary coordinate`,
          400,
          { nodeId, cwd },
        )
      }
    }
    if (nodeId !== 'local') {
      let registered: boolean
      try {
        registered = this.deps.isNodeOnline(nodeId)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        throw new HelmxError(
          'validation_error',
          `cannot verify node '${nodeId}' registration (${err instanceof HelmxError ? err.code : 'unknown'}): ${msg}`,
          400,
          { nodeId },
        )
      }
      if (!registered) {
        throw new HelmxError(
          'validation_error',
          `node '${nodeId}' is not currently registered on this Hub (unknown id or disconnected); refusing to target an arbitrary coordinate`,
          400,
          { nodeId },
        )
      }
    }
    return cwd === undefined ? { nodeId } : { nodeId, cwd }
  }

  async listCatalog(input: { nodeId?: string; cwd?: string }): Promise<ScopedSkillCatalog> {
    const target = this.resolveTarget(input)
    return listScopedSkills(this.deps.skills, this.nodeHost, target.nodeId, target.cwd ?? '')
  }

  async readScoped(input: { skillId: string; path?: string; nodeId?: string; cwd?: string }): Promise<{ text: string }> {
    const target = this.resolveTarget(input)
    const { text } = await this.readResolvedSkillFile({
      skillId: input.skillId,
      path: input.path ?? 'SKILL.md',
      nodeId: target.nodeId,
      cwd: target.cwd ?? '',
    })
    return { text }
  }

  async listAvailableForConversation(
    profileId: string,
    conversation: { nodeId?: string; cwd: string },
    prefetchedProfile?: Promise<Profile | undefined>,
  ): Promise<{ available: SkillSummary[]; nodeUnavailable?: string }> {
    const profile = await (prefetchedProfile ?? this.deps.profiles.get(profileId))
    if (profile === undefined) {
      throw new HelmxError(
        'profile_not_found',
        `conversation-bound profile '${profileId}' does not exist (the skill catalog cannot be filtered by Profile)`,
        500,
        { profileId },
      )
    }
    const activePluginIds = new Set(this.deps.listPlugins().filter(isPluginSummaryActive).map((p) => p.id))
    const scoped = await listScopedSkills(this.deps.skills, this.nodeHost, conversation.nodeId, conversation.cwd)
    return {
      available: scoped.skills.filter((skill) => isSkillAvailable(skill, profile, activePluginIds)),
      ...(scoped.nodeUnavailable !== undefined ? { nodeUnavailable: scoped.nodeUnavailable } : {}),
    }
  }

  async loadSkillForConversation(
    conversationId: number,
    input: { skillId: string; path?: string },
  ): Promise<{ text: string; references?: string[] }> {
    const conversation = this.deps.getConversation(conversationId)
    const profileId = conversation.profileId
    const profile = await this.deps.profiles.get(profileId)
    if (profile === undefined) {
      throw new HelmxError(
        'profile_not_found',
        `conversation-bound profile '${profileId}' does not exist; cannot determine skill availability`,
        500,
        { profileId },
      )
    }
    const activePluginIds = new Set(this.deps.listPlugins().filter(isPluginSummaryActive).map((p) => p.id))
    return this.readResolvedSkillFile({
      skillId: input.skillId,
      ...(input.path !== undefined ? { path: input.path } : {}),
      nodeId: conversation.nodeId,
      cwd: conversation.cwd,
      includeReferences: input.path === undefined || input.path === 'SKILL.md',
      authorize: (skill) => {
        if (isSkillAvailable(skill, profile, activePluginIds)) return
        throw new HelmxError(
          'skill_not_available',
          `skill '${input.skillId}' is unavailable for profile '${profileId}' (not whitelisted, or its managing plugin is disabled); adjust the profile skills config to use it`,
          403,
          {
            skillId: input.skillId,
            profileId,
            ...(skill.managedByPlugin !== undefined ? { managedByPlugin: skill.managedByPlugin } : {}),
          },
        )
      },
    })
  }

  private async readResolvedSkillFile(params: {
    skillId: string
    path?: string
    nodeId: string | undefined
    cwd: string
    includeReferences?: boolean
    authorize?: (skill: SkillSummary) => void
  }): Promise<{ text: string; references?: string[] }> {
    const isSkillMd = params.path === undefined || params.path === 'SKILL.md'
    const hubSkill =
      this.deps.skills.get !== undefined
        ? await this.deps.skills.get(params.skillId)
        : (await this.deps.skills.list()).find((skill) => skill.id === params.skillId)
    if (hubSkill !== undefined) {
      params.authorize?.(hubSkill)
      if (!isSkillMd && params.path !== undefined) {
        const expanded = expandSkillDirectoryPrefix(hubSkill.references, params.path)
        if (expanded !== undefined) {
          return {
            text: formatExpandedSkillDirectory(
              this.deps.redact(expanded.prefix),
              this.deps.redact(expanded.listing),
            ),
          }
        }
        if (params.path.endsWith('/')) {
          const trimmed = params.path.slice(0, -1)
          const safeSkillId = this.deps.redact(params.skillId)
          try {
            assertSafeSkillRelativePath(trimmed)
          } catch (err) {
            throw new HelmxError(
              'validation_error',
              `Invalid skill-relative path: ${this.deps.redact(err instanceof Error ? err.message : String(err))}`,
              400,
              { skillId: safeSkillId, path: this.deps.redact(params.path) },
            )
          }
          const safeTrimmed = this.deps.redact(trimmed)
          throw new HelmxError(
            'not_found',
            `skill directory not found: ${safeSkillId}/${safeTrimmed}`,
            404,
            { skillId: safeSkillId, path: safeTrimmed },
          )
        }
      }
      const text = await this.deps.skills.readFile(params.skillId, params.path)
      const refs =
        isSkillMd && params.includeReferences === true && hubSkill.references.length > 0
          ? hubSkill.references
          : undefined
      return { text, ...(refs !== undefined ? { references: refs } : {}) }
    }
    // Node files can never claim host plugin management; synthesize a plain summary for whitelist checks.
    params.authorize?.({ id: params.skillId, name: params.skillId, references: [], source: 'node' })
    return readNodeSkillFileWithMeta(
      this.nodeHost,
      params.nodeId,
      params.cwd,
      params.skillId,
      params.path ?? 'SKILL.md',
      { includeReferences: isSkillMd && params.includeReferences === true },
    )
  }

  /**
   * Plugin-host skill file reader (`ctx.host.skills.readFile`):
   * - Validates `skillId` and relative `path` at the boundary (`400 validation_error`);
   * - With `options.conversationId`: delegates to `loadSkillForConversation` (enforces `Profile.skills`
   *   whitelist, active plugin ownership, and `Hub > ~/.agents/skills > node/workspace` priority);
   * - Without `conversationId`: enforces active plugin ownership (plus `Profile.skills` whitelist when
   *   `profileId` is given) and resolves across `Hub > ~/.agents/skills > node/workspace` for `(nodeId, cwd)`;
   * - Normalizes local `FileNotFoundError` to `404 not_found` and symlink/non-regular-file errors to `400 validation_error`.
   */
  async readForHost(
    skillId: string,
    path?: string,
    options?: HostSkillReadOptions,
  ): Promise<string> {
    if (typeof skillId !== 'string') {
      throw new HelmxError('validation_error', 'skillId must be a non-empty string', 400)
    }
    try {
      assertSkillId(skillId)
    } catch (err) {
      throw new HelmxError(
        'validation_error',
        `Invalid skill id: ${err instanceof Error ? err.message : String(err)}`,
        400,
        { skillId },
      )
    }
    let normalizedPath: string | undefined
    if (path !== undefined) {
      if (typeof path !== 'string') {
        throw new HelmxError('validation_error', 'skill file path must be a string', 400, { skillId })
      }
      try {
        normalizedPath = assertSafeSkillRelativePath(path)
      } catch (err) {
        throw new HelmxError(
          'validation_error',
          `Invalid skill-relative path: ${err instanceof Error ? err.message : String(err)}`,
          400,
          { skillId, path },
        )
      }
    }
    if (options !== undefined && (options === null || typeof options !== 'object' || Array.isArray(options))) {
      throw new HelmxError('validation_error', 'skill read options must be a plain object', 400)
    }

    const effectivePath = normalizedPath ?? 'SKILL.md'
    const runRead = async (): Promise<string> => {
      if (options?.conversationId !== undefined) {
        if (options.nodeId !== undefined || options.cwd !== undefined || options.profileId !== undefined) {
          throw new HelmxError(
            'validation_error',
            'conversationId is mutually exclusive with nodeId, cwd, and profileId',
            400,
            {
              conversationId: options.conversationId,
              nodeId: options.nodeId,
              cwd: options.cwd,
              profileId: options.profileId,
            },
          )
        }
        if (!Number.isSafeInteger(options.conversationId) || options.conversationId < 1) {
          throw new HelmxError(
            'validation_error',
            `conversationId must be a positive integer (got ${String(options.conversationId)})`,
            400,
            { conversationId: options.conversationId },
          )
        }
        const loaded = await this.loadSkillForConversation(options.conversationId, {
          skillId,
          ...(normalizedPath !== undefined ? { path: normalizedPath } : {}),
        })
        return loaded.text
      }

      let nodeId = 'local'
      if (options?.nodeId !== undefined) {
        if (!isValidNodeId(options.nodeId)) {
          throw new HelmxError('validation_error', `Invalid nodeId: ${String(options.nodeId)}`, 400, {
            nodeId: options.nodeId,
          })
        }
        nodeId = options.nodeId
      }

      let cwd = ''
      if (options?.cwd !== undefined) {
        if (typeof options.cwd !== 'string' || !isAbsoluteTargetPath(options.cwd)) {
          throw new HelmxError(
            'validation_error',
            `cwd must be an absolute path in the target node's own shape: ${String(options.cwd)}`,
            400,
            { nodeId, cwd: options.cwd },
          )
        }
        const normalizedCwd = pathRulesForShape(targetPathShape(options.cwd)).normalize(options.cwd)
        if (normalizedCwd.split(/[\\/]/).includes('..')) {
          throw new HelmxError(
            'validation_error',
            `cwd must normalize without '..' escapes (got ${options.cwd} -> ${normalizedCwd})`,
            400,
            { nodeId, cwd: options.cwd },
          )
        }
        cwd = options.cwd
      }

      let profile: Profile | undefined
      if (options?.profileId !== undefined) {
        if (typeof options.profileId !== 'string' || options.profileId.trim() === '') {
          throw new HelmxError('validation_error', 'profileId must be a non-empty string', 400, {
            profileId: options.profileId,
          })
        }
        const trimmedProfileId = options.profileId.trim()
        profile = await this.deps.profiles.get(trimmedProfileId)
        if (profile === undefined) {
          throw new HelmxError('profile_not_found', `profile '${trimmedProfileId}' does not exist`, 404, {
            profileId: trimmedProfileId,
          })
        }
      }

      const activePluginIds = new Set(this.deps.listPlugins().filter(isPluginSummaryActive).map((p) => p.id))
      const loaded = await this.readResolvedSkillFile({
        skillId,
        ...(normalizedPath !== undefined ? { path: normalizedPath } : {}),
        nodeId,
        cwd,
        authorize: (skill) => {
          if (profile !== undefined) {
            if (isSkillAvailable(skill, profile, activePluginIds)) return
            throw new HelmxError(
              'skill_not_available',
              `skill '${skillId}' is unavailable for profile '${profile.id}' (not whitelisted, or its managing plugin is disabled)`,
              403,
              {
                skillId,
                profileId: profile.id,
                ...(skill.managedByPlugin !== undefined ? { managedByPlugin: skill.managedByPlugin } : {}),
              },
            )
          }
          if (isSkillOwnerActive(skill.managedByPlugin, activePluginIds)) return
          throw new HelmxError(
            'skill_not_available',
            `skill '${skillId}' is unavailable because its managing plugin '${skill.managedByPlugin ?? 'unknown'}' is disabled`,
            403,
            {
              skillId,
              ...(skill.managedByPlugin !== undefined ? { managedByPlugin: skill.managedByPlugin } : {}),
            },
          )
        },
      })
      return loaded.text
    }

    try {
      return await runRead()
    } catch (err) {
      if (err instanceof HelmxError) throw err
      if (err instanceof FileNotFoundError) {
        throw new HelmxError('not_found', `skill file not found: ${skillId}/${effectivePath}`, 404, {
          skillId,
          path: effectivePath,
        })
      }
      if (err instanceof Error) {
        const errno = (err as NodeJS.ErrnoException).code
        if (typeof errno === 'string' && errno !== '') {
          throw new HelmxError(
            'io_error',
            `failed to read skill file ${skillId}/${effectivePath} (${errno}): ${err.message}`,
            500,
            { skillId, path: effectivePath, code: errno },
          )
        }
        throw new HelmxError('validation_error', err.message, 400, { skillId, path: effectivePath })
      }
      throw err
    }
  }
}

export { nodeSkillsUnavailableSection }

/**
 * Shared read handler for HTTP `GET /api/skills/:id` and `core:skills.read`:
 * validates relative `path`, enforces `cwd` requires `nodeId`, and delegates
 * to `scopedSkills` when `nodeId` is specified or Hub `skills.readFile` otherwise.
 */
export async function readSkillForOperation(
  skills: Pick<SkillReader, 'readFile'>,
  scopedSkills: Pick<ScopedSkillService, 'readScoped'> | undefined,
  input: { id: string; path?: string; nodeId?: string; cwd?: string },
): Promise<{ text: string }> {
  const { id, path, nodeId, cwd } = input
  if (path !== undefined && !isSafeRelativePath(path)) {
    throw new HelmxError('path_traversal', `skill file path out of bounds: ${id}/${path}`, 400)
  }
  if (cwd !== undefined && nodeId === undefined) {
    throw new HelmxError('validation_error', 'cwd requires an explicit nodeId', 400, { cwd })
  }
  if (nodeId !== undefined) {
    if (scopedSkills === undefined) {
      throw new HelmxError('unsupported', 'scoped skill reader is not available', 501)
    }
    return scopedSkills.readScoped({
      skillId: id,
      ...(path !== undefined ? { path } : {}),
      nodeId,
      ...(cwd !== undefined ? { cwd } : {}),
    })
  }
  const text = await skills.readFile(id, path)
  return { text }
}
