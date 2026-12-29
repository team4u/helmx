/**
 * ProfileService (`@helmx/platform`): manages `profiles/<id>/` (`profile.json` + `SYSTEM.md`),
 * two-file default bootstrap with rollback, and managed-guard CRUD.
 */
import { randomUUID } from 'node:crypto'
import { readdir, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import {
  errorMessageOf,
  assertProfileId,
  DEFAULT_PROFILE_ID,
  HelmxError,
  isJsonObject,
  validateProfileInput,
  type Profile,
  type ProfileChangedEvent,
} from '@helmx/protocol'
import {
  atomicWriteFile,
  atomicWriteJson,
  readJsonFileOptional,
  readTextFile,
  renameAtomically,
  withFileLock,
} from '@helmx/env-io'
import { assertModelPresetEnabled, assertStarterModelsEnabled, WriteGuard, type PlatformWriteOptions } from './write-guard.js'

export type { Profile }

const DEFAULT_PROFILE_NAME = 'Personal Assistant'
const PATCH_DIRECT_KEYS = ['name', 'tags', 'skills', 'starters', 'resources', 'restrictToCwd', 'system'] as const
const PATCH_CLEARABLE_KEYS = ['model', 'thinkingLevel'] as const
const PATCH_KEYS = new Set(['id', 'managedByPlugin', ...PATCH_DIRECT_KEYS, ...PATCH_CLEARABLE_KEYS])

const systemPrompt = (identity: string) => [
  '# System Prompt',
  '',
  identity,
  '',
  'Use Markdown for normal replies. When you create or edit files on the node (including paths outside cwd), link them using standard Markdown links (e.g. `[filename](path/to/file)` or `[filename](<path>)`) so users can open and preview them directly on Web. When delivering standalone artifacts (reports, images, generated outputs), register them via `write/edit(..., artifact: true)` or `register_artifact({ path })`, and link them using `[filename](artifact:<id>)` or `![image](artifact:<id>)`.',
  '',
].join('\n')

export const SYSTEM_DEFAULT = systemPrompt(
  'You are an assistant running on the Helmx microkernel. Help with personal tasks and project work according to the current conversation.',
)
const NEUTRAL_SYSTEM = systemPrompt('You are an agent running on the Helmx microkernel.')

export interface ProfileServiceEvents { publish(type: 'profile.changed', payload: ProfileChangedEvent): unknown }
export interface ProfileDeleteDeps { isProfileInUse(profileId: string): boolean | Promise<boolean> }
export interface ProfileMutationHooks {
  readonly assertModelEnabled?: (providerId: string, modelId: string) => void
  readonly alignProfileConversations?: (profileId: string) => Promise<void> | void
  readonly isProfileInUse?: (profileId: string) => Promise<boolean> | boolean
}

type ProfileSaveHooks = Pick<ProfileMutationHooks, 'assertModelEnabled' | 'alignProfileConversations'>

type BootstrapSnapshot = string | null | 'directory'

const describeFailure = (e: unknown) =>
  e === undefined ? undefined : e instanceof HelmxError ? `${e.code}: ${e.message}` : errorMessageOf(e)

export function bootstrapCleanupError(primaryError: unknown, cleanupErrors: string[]): HelmxError {
  const primary = describeFailure(primaryError)
  return new HelmxError(
    'profile_bootstrap_cleanup_failed',
    primary === undefined
      ? `default profile bootstrap committed but staging cleanup failed: ${cleanupErrors.join('; ')}`
      : `default profile bootstrap failed (${primary}) and staging cleanup also failed: ${cleanupErrors.join('; ')}`,
    500,
    { ...(primary === undefined ? {} : { cause: primary }), cleanupErrors },
  )
}

async function snapshotTarget(path: string): Promise<BootstrapSnapshot> {
  try { return await readFile(path, 'utf8') } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return null
    if (code === 'EISDIR' || code === 'ENOTDIR') return 'directory'
    throw error
  }
}

async function restoreTarget(path: string, snap: BootstrapSnapshot): Promise<void> {
  if (snap === 'directory') return
  if (snap === null) await rm(path, { force: true })
  else await atomicWriteFile(path, snap)
}

const managedImmutableError = (profileId: string, managedByPlugin: string | undefined) =>
  new HelmxError(
    'profile_managed_by_plugin',
    `profile ${profileId} hosting metadata is declared by a plugin and cannot be set, modified, or removed`,
    403,
    { profileId, managedByPlugin },
  )

function assertDeletableId(id: string): void {
  if (id === DEFAULT_PROFILE_ID) {
    throw new HelmxError('profile_default_locked', `default profile '${DEFAULT_PROFILE_ID}' cannot be deleted`, 403, { profileId: id })
  }
}

const inUseError = (id: string) => new HelmxError('profile_in_use', `profile ${id} is still bound by conversations; unbind before deleting`, 409, { profileId: id })

export class ProfileService {
  private readonly cache = new Map<string, { mtimeMs: number; size: number; profile: Profile }>()
  private readonly bindings = new Map<string, number>()
  private readonly deleting = new Set<string>()
  private mutationEpochValue = 0
  private readonly guard: WriteGuard

  constructor(private readonly dataDir: string, private readonly events?: ProfileServiceEvents, options: PlatformWriteOptions = {}) {
    this.guard = new WriteGuard(options)
  }

  get mutationEpoch(): number { return this.mutationEpochValue }

  invalidateCache(id?: string): void {
    this.mutationEpochValue += 1
    if (id !== undefined) this.cache.delete(id)
    else this.cache.clear()
  }

  private dirOf(id: string): string { return join(this.dataDir, 'profiles', id) }

  async ensureDefault(): Promise<Profile> {
    this.guard.check()
    const dir = this.dirOf(DEFAULT_PROFILE_ID)
    const filePath = join(dir, 'profile.json')
    const systemPath = join(dir, 'SYSTEM.md')
    return withFileLock(filePath, async () => {
      const existing = await this.get(DEFAULT_PROFILE_ID)
      if (existing) return existing
      const profile: Profile = { id: DEFAULT_PROFILE_ID, name: DEFAULT_PROFILE_NAME, tags: [DEFAULT_PROFILE_ID], managedByPlugin: 'core:profiles' }
      const before = { profile: await snapshotTarget(filePath), system: await snapshotTarget(systemPath) }
      this.guard.check()
      const stagedProfile = join(dir, `.profile.json.stage-${randomUUID()}`)
      const stagedSystem = join(dir, `.SYSTEM.md.stage-${randomUUID()}`)
      let primaryError: unknown
      let cleanupErrors: string[] = []
      try {
        await atomicWriteJson(stagedProfile, profile)
        await atomicWriteFile(stagedSystem, SYSTEM_DEFAULT)
        this.guard.check()
        await renameAtomically(stagedProfile, filePath)
        try {
          this.guard.check()
          await renameAtomically(stagedSystem, systemPath)
        } catch (error) {
          try {
            await restoreTarget(filePath, before.profile)
            await restoreTarget(systemPath, before.system)
          } catch (rollbackError) {
            throw new HelmxError(
              'profile_bootstrap_rollback_failed',
              `default profile bootstrap failed (${describeFailure(error)}) and the rollback to the pre-commit snapshot failed too: ${errorMessageOf(rollbackError)}`,
              500,
              { cause: String(error), rollbackError: String(rollbackError) },
            )
          }
          throw error
        }
      } catch (error) {
        primaryError = error
      } finally {
        const cleanup = await Promise.allSettled([rm(stagedProfile, { force: true }), rm(stagedSystem, { force: true })])
        cleanupErrors = cleanup.flatMap((r) => (r.status === 'rejected' ? [String(r.reason)] : []))
      }
      if (cleanupErrors.length > 0) throw bootstrapCleanupError(primaryError, cleanupErrors)
      if (primaryError !== undefined) throw primaryError
      this.cache.delete(profile.id)
      return profile
    })
  }

  async list(): Promise<Profile[]> {
    let entries: string[]
    try { entries = await readdir(join(this.dataDir, 'profiles')) } catch (err) {
      if ((err as { code?: string }).code === 'ENOENT') return []
      throw err
    }
    const profiles: Profile[] = []
    for (const entry of entries) { const p = await this.get(entry); if (p) profiles.push(p) }
    return profiles.sort((a, b) => a.id.localeCompare(b.id))
  }

  async get(id: string): Promise<Profile | undefined> {
    assertProfileId(id)
    const filePath = join(this.dirOf(id), 'profile.json')
    let info: { mtimeMs: number; size: number }
    try { info = await stat(filePath) } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') { this.cache.delete(id); return undefined }
      throw err
    }
    const cached = this.cache.get(id)
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return structuredClone(cached.profile)
    const value = await readJsonFileOptional(filePath)
    if (value === undefined) { this.cache.delete(id); return undefined }
    if (!isJsonObject(value)) throw new Error(`profile.json has invalid structure: ${id}`)
    const profile = validateProfileInput({ ...value, id })
    this.cache.set(id, { mtimeMs: info.mtimeMs, size: info.size, profile })
    return structuredClone(profile)
  }

  async save(input: unknown): Promise<Profile> {
    this.guard.check()
    if (!isJsonObject(input)) throw new Error('profile must be an object')
    const rawSystem = input['system']
    if (rawSystem !== undefined && typeof rawSystem !== 'string') throw new Error('profile system must be a string')
    const profile = validateProfileInput(input)
    const dir = this.dirOf(profile.id)
    const existing = await this.get(profile.id)
    await this.guard.run(() => atomicWriteJson(join(dir, 'profile.json'), profile))
    this.invalidateCache(profile.id)
    if (rawSystem !== undefined) await this.updateSystem(profile.id, rawSystem)
    else if (!existing) await this.guard.run(() => atomicWriteFile(join(dir, 'SYSTEM.md'), NEUTRAL_SYSTEM))
    this.events?.publish('profile.changed', { type: 'profile.changed', profile })
    return profile
  }

  /** Concurrent bindings may share a profile. Deletion must exclude them through the asynchronous rm. */
  reserveBinding(id: string): Disposable {
    if (this.deleting.has(id)) throw new HelmxError('profile_deleting', `Profile '${id}' is being deleted`, 409, { profileId: id })
    this.bindings.set(id, (this.bindings.get(id) ?? 0) + 1)
    return { [Symbol.dispose]: () => {
      const remaining = this.bindings.get(id)! - 1
      if (remaining) this.bindings.set(id, remaining)
      else this.bindings.delete(id)
    } }
  }

  async delete(id: string, deps?: ProfileDeleteDeps): Promise<void> {
    this.guard.check()
    assertProfileId(id)
    assertDeletableId(id)
    if (this.bindings.has(id) || this.deleting.has(id)) throw inUseError(id)
    this.deleting.add(id)
    try {
      if (await deps?.isProfileInUse(id)) throw inUseError(id)
      const existing = await this.get(id)
      await this.guard.run(() => rm(this.dirOf(id), { recursive: true, force: true }))
      this.invalidateCache(id)
      if (existing) this.events?.publish('profile.changed', { type: 'profile.changed', profile: existing, removed: true })
    } finally { this.deleting.delete(id) }
  }

  async getSystem(id: string): Promise<string> {
    assertProfileId(id)
    return readTextFile(join(this.dirOf(id), 'SYSTEM.md'))
  }

  async updateSystem(id: string, text: string): Promise<string> {
    this.guard.check()
    assertProfileId(id)
    if (typeof text !== 'string') throw new Error('system text must be a string')
    const path = join(this.dirOf(id), 'SYSTEM.md')
    return withFileLock(path, async () => {
      this.guard.check()
      return this.guard.run(async () => { await atomicWriteFile(path, text); return text })
    })
  }

  private async requireExisting(profileId: string): Promise<Profile> {
    const found = await this.get(profileId)
    if (!found) throw new HelmxError('not_found', `profile not found: ${profileId}`, 404, { profileId })
    return found
  }

  async getEnriched(id: string): Promise<Profile> {
    const found = await this.requireExisting(id)
    return { ...found, system: await this.getSystem(found.id) }
  }

  private async commitGuarded(
    profile: Profile,
    hooks: ProfileSaveHooks | undefined,
    checkStarters = true,
  ): Promise<Profile> {
    assertModelPresetEnabled(profile.model, hooks?.assertModelEnabled)
    if (checkStarters) assertStarterModelsEnabled(profile.starters, hooks?.assertModelEnabled)
    const saved = await this.save(profile)
    await hooks?.alignProfileConversations?.(saved.id)
    return { ...saved, system: await this.getSystem(saved.id) }
  }

  async createProfile(profile: Profile, hooks?: ProfileSaveHooks): Promise<Profile> {
    if (profile.managedByPlugin !== undefined) {
      throw new HelmxError('profile_managed_by_plugin', 'managedByPlugin is declared by plugin bootstrap and cannot be set via profile create', 403, { profileId: profile.id })
    }
    const existing = await this.get(profile.id)
    if (existing?.managedByPlugin !== undefined) {
      throw new HelmxError('profile_managed_by_plugin', `cannot overwrite plugin-managed profile ${profile.id}`, 403, { profileId: profile.id, managedByPlugin: existing.managedByPlugin })
    }
    return this.commitGuarded(profile, hooks)
  }

  async replaceProfile(profileId: string, profile: Profile, hooks?: ProfileSaveHooks): Promise<Profile> {
    if (profile.id !== undefined && profile.id !== profileId) {
      throw new HelmxError('validation_error', 'body.id (when provided) must match the path parameter', 400)
    }
    const existing = await this.requireExisting(profileId)
    if (profile.managedByPlugin !== existing.managedByPlugin) throw managedImmutableError(profileId, existing.managedByPlugin)
    return this.commitGuarded({ ...profile, id: profileId }, hooks)
  }

  async patchProfile(
    profileId: string,
    rawInput: Record<string, unknown>,
    parsedPatch: Profile,
    hooks?: ProfileSaveHooks,
  ): Promise<Profile> {
    const existing = await this.requireExisting(profileId)
    if (Object.hasOwn(rawInput, 'managedByPlugin') && rawInput['managedByPlugin'] !== existing.managedByPlugin) {
      throw managedImmutableError(profileId, existing.managedByPlugin)
    }
    const keys = Object.keys(rawInput)
    for (const key of keys) {
      if (!PATCH_KEYS.has(key)) throw new HelmxError('validation_error', `profile '${profileId}' contains unknown field '${key}'`, 400)
    }
    if (!keys.some((k) => k !== 'id' && k !== 'managedByPlugin')) {
      throw new HelmxError('validation_error', 'profile update requires at least one updatable field', 400)
    }
    const merged = { ...existing, id: profileId }
    const copy = <K extends keyof Profile>(key: K) => { merged[key] = parsedPatch[key] }
    for (const key of PATCH_DIRECT_KEYS) if (Object.hasOwn(rawInput, key)) copy(key)
    for (const key of PATCH_CLEARABLE_KEYS) {
      if (!Object.hasOwn(rawInput, key)) continue
      if (rawInput[key] === '') delete merged[key]
      else copy(key)
    }
    if (existing.managedByPlugin === undefined) delete merged.managedByPlugin
    return this.commitGuarded(merged, hooks, Object.hasOwn(rawInput, 'starters'))
  }

  async deleteProfile(profileId: string, hooks?: Pick<ProfileMutationHooks, 'isProfileInUse'>): Promise<void> {
    if (hooks?.isProfileInUse && (await hooks.isProfileInUse(profileId))) throw inUseError(profileId)
    assertDeletableId(profileId)
    const target = await this.get(profileId)
    if (target?.managedByPlugin !== undefined) {
      throw new HelmxError('profile_managed_by_plugin', `profile ${profileId} is managed by plugin ${target.managedByPlugin} and cannot be deleted`, 403, { profileId, managedByPlugin: target.managedByPlugin })
    }
    await this.delete(profileId, hooks?.isProfileInUse ? { isProfileInUse: async (pid) => Boolean(await hooks.isProfileInUse!(pid)) } : undefined)
  }
}
