/**
 * ProfileService (`@helmx/platform`): manages `profiles/<id>/` (profile.json + SYSTEM.md).
 * Satisfies the kernel's `ProfileReader` / `ProfileCatalogPort` contracts structurally (ports live on the
 * kernel consumer side); Profile schema validation
 * (`validateProfileInput`) is the shared contract in `@helmx/protocol`.
 * An empty or omitted model means unconfigured—runtime reports an explicit error rather than fabricating a default model in the service layer.
 * Long-term MEMORY.md is autonomously managed by the builtin:memory plugin and does not belong here.
 */
import { readdir, rm, stat } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DEFAULT_PROFILE_ID, HelmxError, assertProfileId, isJsonObject, validateProfileInput } from '@helmx/protocol'
import type { Profile, ProfileChangedEvent, ProfileStarterPrompt } from '@helmx/protocol'
import { readFile } from 'node:fs/promises'
import { atomicWriteFile, atomicWriteJson, readJsonFileOptional, readTextFile, renameAtomically, withFileLock } from '@helmx/env-io'
import { WriteGuard, type PlatformWriteOptions } from './write-guard.js'

export type { Profile }

const DEFAULT_PROFILE_NAME = 'Personal Assistant'
/**
 * Default resident system prompt written for a newly created Profile (zero hardcoded plugin/skill/worktree copy).
 * Enabled plugins dynamically inject their own capabilities (skills, memory, etc.) via hooks.
 */
export const SYSTEM_DEFAULT = [
  '# System Prompt',
  '',
  'You are a personal assistant running on the Helmx microkernel.',
  '',
  'Use Markdown for normal replies. When generating files for users to view on Web, register artifacts via `write/edit(..., artifact: true)` or `register_artifact({ path })`, and link them in your reply using `[filename](artifact:<id>)` or `![image](artifact:<id>)`.',
  '',
].join('\n')

function profileDir(dataDir: string, id: string): string {
  return join(dataDir, 'profiles', id)
}

/** Validate file asset against the current contract without guessing legacy formats or ignoring unknown execution fields. */
function normalizeProfile(value: unknown, id: string): Profile {
  if (!isJsonObject(value)) throw new Error(`profile.json has invalid structure: ${id}`)
  return validateProfileInput({ ...value, id })
}

/**
 * Optional event publish port (narrow structural slice of the runtime's EventHub):
 * ProfileService emits `profile.changed` after successful save/delete so connected
 * Web/CLI clients re-read the profile catalog. Omitted in pure-service tests.
 */
export interface ProfileServiceEvents {
  publish(type: 'profile.changed', payload: ProfileChangedEvent): unknown
}

/** Binding re-check dependency before deletion: the host injects a conversation query so deletion closes the race
 * window between a fast-path check, concurrent binding, and disk removal. */
export interface ProfileDeleteDeps {
  isProfileInUse(profileId: string): boolean | Promise<boolean>
}

/** Host-provided policy hooks for user/action Profile mutations (the kernel supplies model + conversation alignment). */
export interface ProfileMutationHooks {
  /** Reject disabled models before saving (`409 model_disabled`). */
  readonly assertModelEnabled?: (providerId: string, modelId: string) => void
  /** Re-align bound conversations after saving a Profile. */
  readonly alignProfileConversations?: (profileId: string) => Promise<void> | void
  /** Check whether any conversation still binds the Profile (`409 profile_in_use`). */
  readonly isProfileInUse?: (profileId: string) => Promise<boolean> | boolean
}

export class ProfileService {
  private readonly cache = new Map<string, { mtimeMs: number; size: number; profile: Profile }>()
  private mutationEpochValue = 0
  private readonly guard: WriteGuard

  constructor(
    private readonly dataDir: string,
    private readonly events?: ProfileServiceEvents,
    options: PlatformWriteOptions = {},
  ) {
    this.guard = new WriteGuard(options)
  }

  get mutationEpoch(): number {
    return this.mutationEpochValue
  }

  /** Invalidate cached `profile.json` entries (invoked by `AssetReloader` on `profiles/` changes or after mutations). */
  invalidateCache(id?: string): void {
    this.mutationEpochValue += 1
    if (id !== undefined) this.cache.delete(id)
    else this.cache.clear()
  }

  /**
   * Bootstrap the default assistant profile on first startup (returns existing profile unchanged without
   * overwriting user edits). Runs under the `profile.json` write lock so concurrent bootstrap attempts never
   * race into duplicate writes.
   *
   * Two-file commit: both targets are snapshotted, their new contents are fully staged (fsynced temp files),
   * the live host guard is consulted at the final decision point, and the two renames are the commit (the
   * guard is consulted again between them). If the second guard rejects or any step after the first rename
   * fails, both targets are restored to the pre-commit snapshot; a rollback that itself fails is reported
   * explicitly (`profile_bootstrap_rollback_failed`) instead of being swallowed. A rejected or failed
   * bootstrap therefore never leaves a half-written Profile behind.
   */
  async ensureDefault(): Promise<Profile> {
    this.guard.check()
    const dir = profileDir(this.dataDir, DEFAULT_PROFILE_ID)
    const filePath = join(dir, 'profile.json')
    const systemPath = join(dir, 'SYSTEM.md')
    return withFileLock(filePath, async () => {
      const existing = await this.get(DEFAULT_PROFILE_ID)
      if (existing !== undefined) return existing
      const profile: Profile = {
        id: DEFAULT_PROFILE_ID,
        name: DEFAULT_PROFILE_NAME,
        tags: [DEFAULT_PROFILE_ID],
        managedByPlugin: 'core:profiles',
      }
      const before = await snapshotBootstrapTargets(filePath, systemPath)
      // Decision point: no staging work starts once the host is closed/fatal.
      this.guard.check()
      const stagedProfile = join(dir, `.profile.json.stage-${randomUUID()}`)
      const stagedSystem = join(dir, `.SYSTEM.md.stage-${randomUUID()}`)
      let primaryError: unknown
      let cleanupErrors: string[] = []
      try {
        await atomicWriteJson(stagedProfile, profile)
        await atomicWriteFile(stagedSystem, SYSTEM_DEFAULT)
        // Pre-commit window: both stages are complete (each write awaited); the live guard runs immediately
        // before the first rename so a host that turned closed/fatal during staging commits nothing.
        this.guard.check()
        await renameAtomically(stagedProfile, filePath)
        try {
          // Second-file window: a host that turned closed/fatal here must not keep a half-written Profile.
          this.guard.check()
          await renameAtomically(stagedSystem, systemPath)
        } catch (error) {
          await rollbackBootstrap(error, before, filePath, systemPath)
          throw error
        }
      } catch (error) {
        primaryError = error
      } finally {
        const cleanup = await Promise.allSettled([rm(stagedProfile, { force: true }), rm(stagedSystem, { force: true })])
        cleanupErrors = cleanup.flatMap((result) => (result.status === 'rejected' ? [String(result.reason)] : []))
      }
      // Stage cleanup failures are never swallowed: reported together with the primary failure when the commit
      // failed, or on their own when the commit succeeded (explicit, never a silent leftover temp file).
      if (cleanupErrors.length > 0) throw bootstrapCleanupError(primaryError, cleanupErrors)
      if (primaryError !== undefined) throw primaryError
      this.cache.delete(profile.id)
      return profile
    })
  }

  async list(): Promise<Profile[]> {
    const root = join(this.dataDir, 'profiles')
    let entries: string[]
    try {
      entries = await readdir(root)
    } catch (err) {
      if ((err as { code?: string }).code === 'ENOENT') return []
      throw err
    }
    const profiles: Profile[] = []
    for (const entry of entries) {
      const profile = await this.get(entry)
      if (profile !== undefined) profiles.push(profile)
    }
    profiles.sort((a, b) => a.id.localeCompare(b.id))
    return profiles
  }

  async get(id: string): Promise<Profile | undefined> {
    assertProfileId(id)
    const filePath = join(profileDir(this.dataDir, id), 'profile.json')
    let info: { mtimeMs: number; size: number }
    try {
      info = await stat(filePath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        this.cache.delete(id)
        return undefined
      }
      throw err
    }
    const cached = this.cache.get(id)
    if (cached !== undefined && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
      return structuredClone(cached.profile)
    }
    const value = await readJsonFileOptional(filePath)
    if (value === undefined) {
      this.cache.delete(id)
      return undefined
    }
    const profile = normalizeProfile(value, id)
    this.cache.set(id, { mtimeMs: info.mtimeMs, size: info.size, profile })
    return structuredClone(profile)
  }

  /** Create or replace a profile (if system is provided, atomically syncs to SYSTEM.md without writing it into profile.json). */
  async save(input: unknown): Promise<Profile> {
    this.guard.check()
    if (!isJsonObject(input)) throw new Error('profile must be an object')
    const rawSystem = input['system']
    if (rawSystem !== undefined && typeof rawSystem !== 'string') {
      throw new Error('profile system must be a string')
    }
    const profile = validateProfileInput(input)
    const dir = profileDir(this.dataDir, profile.id)
    const existing = await this.get(profile.id)
    // Final write through the guard after the existence read.
    await this.guard.run(() => atomicWriteJson(join(dir, 'profile.json'), profile))
    this.invalidateCache(profile.id)
    if (rawSystem !== undefined) {
      await this.updateSystem(profile.id, rawSystem)
    } else if (existing === undefined) {
      // Second file of a new Profile: its own final write through the guard.
      await this.guard.run(() => atomicWriteFile(join(dir, 'SYSTEM.md'), SYSTEM_DEFAULT))
    }
    // Emit only after all writes succeed: validateProfileInput already strips `system` (detail endpoints attach it on demand).
    this.events?.publish('profile.changed', { type: 'profile.changed', profile } satisfies ProfileChangedEvent)
    return profile
  }

  /**
   * Delete a profile; the default assistant profile is protected and cannot be deleted.
   * deps.isProfileInUse (optional): re-checks right before deleting on disk that no conversation binds this profile,
   * throwing 409 profile_in_use if bound (prevents TOCTOU races across awaits between route check and concurrent create/PATCH);
   * when omitted, only the default profile protection applies (caller is responsible for checking bindings).
   */
  async delete(id: string, deps?: ProfileDeleteDeps): Promise<void> {
    this.guard.check()
    assertProfileId(id)
    if (id === DEFAULT_PROFILE_ID) {
      throw new HelmxError(
        'profile_default_locked',
        `default profile '${DEFAULT_PROFILE_ID}' cannot be deleted`,
        403,
        { profileId: id },
      )
    }
    if (deps !== undefined && (await deps.isProfileInUse(id))) {
      throw new HelmxError('profile_in_use', `profile ${id} is still bound by conversations; unbind before deleting`, 409, {
        profileId: id,
      })
    }
    const existing = await this.get(id)
    // Final removal through the guard after the in-use/existence reads.
    await this.guard.run(() => rm(profileDir(this.dataDir, id), { recursive: true, force: true }))
    this.invalidateCache(id)
    // Notify only for a profile that actually existed (delete on a missing id is an idempotent no-op and must not fabricate a removal event).
    if (existing !== undefined) {
      this.events?.publish('profile.changed', {
        type: 'profile.changed',
        profile: existing,
        removed: true,
      } satisfies ProfileChangedEvent)
    }
  }

  async getSystem(id: string): Promise<string> {
    assertProfileId(id)
    return readTextFile(join(profileDir(this.dataDir, id), 'SYSTEM.md'))
  }

  async updateSystem(id: string, text: string): Promise<string> {
    this.guard.check()
    assertProfileId(id)
    if (typeof text !== 'string') throw new Error('system text must be a string')
    const path = join(profileDir(this.dataDir, id), 'SYSTEM.md')
    return withFileLock(path, async () => {
      // Lock-turn checkpoint, then the final write through the guard.
      this.guard.check()
      return this.guard.run(async () => {
        await atomicWriteFile(path, text)
        return text
      })
    })
  }

  /** Read a profile by ID enriched with its `SYSTEM.md` body (`404 not_found` when missing). */
  getEnriched(id: string): Promise<Profile> {
    return getProfileWithSystem(this, id)
  }

  /** User/action Profile creation with `managedByPlugin` guard, disabled-model preflight, alignment, and system enrichment. */
  createProfile(
    profile: Profile,
    hooks?: Pick<ProfileMutationHooks, 'assertModelEnabled' | 'alignProfileConversations'>,
  ): Promise<Profile> {
    return createManagedGuardedProfile(this, profile, hooks)
  }

  /** User/action Profile full replacement (`PUT`) with `managedByPlugin` immutability, model preflight, alignment, and enrichment. */
  replaceProfile(
    profileId: string,
    profile: Profile,
    hooks?: Pick<ProfileMutationHooks, 'assertModelEnabled' | 'alignProfileConversations'>,
  ): Promise<Profile> {
    return replaceManagedGuardedProfile(this, profileId, profile, hooks)
  }

  /** User/action Profile partial update (`core:profiles.update`) preserving untouched fields and `managedByPlugin`. */
  patchProfile(
    profileId: string,
    rawInput: Record<string, unknown>,
    parsedPatch: Profile,
    hooks?: Pick<ProfileMutationHooks, 'assertModelEnabled' | 'alignProfileConversations'>,
  ): Promise<Profile> {
    return patchManagedGuardedProfile(this, profileId, rawInput, parsedPatch, hooks)
  }

  /** User/action Profile deletion with in-use check (fast path + service re-check), `managedByPlugin` lock, and default lock. */
  deleteProfile(
    profileId: string,
    hooks?: Pick<ProfileMutationHooks, 'isProfileInUse'>,
  ): Promise<void> {
    return deleteManagedGuardedProfile(this, profileId, hooks)
  }
}

/** Byte snapshot of the two bootstrap targets: `null` = absent, `'directory'` = a directory occupies the path. */
type BootstrapTargetSnapshot = string | null | 'directory'

async function snapshotBootstrapTarget(path: string): Promise<BootstrapTargetSnapshot> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return null
    if (code === 'EISDIR' || code === 'ENOTDIR') return 'directory'
    throw error
  }
}

async function snapshotBootstrapTargets(
  filePath: string,
  systemPath: string,
): Promise<{ profile: BootstrapTargetSnapshot; system: BootstrapTargetSnapshot }> {
  return { profile: await snapshotBootstrapTarget(filePath), system: await snapshotBootstrapTarget(systemPath) }
}

async function restoreBootstrapTarget(path: string, snapshot: BootstrapTargetSnapshot): Promise<void> {
  if (snapshot === 'directory') return // Never replaced (the rename onto a directory fails); nothing to restore.
  if (snapshot === null) await rm(path, { force: true })
  else await atomicWriteFile(path, snapshot)
}

/**
 * Stage cleanup failure: reported together with the primary failure when the commit failed, or on its own
 * when the commit succeeded (a leftover temp file is never silently accepted).
 */
/** Human-readable primary failure for combined error reports (HelmxError keeps its code, e.g. `runtime_closed: ...`). */
function describeBootstrapFailure(error: unknown): string | undefined {
  if (error === undefined) return undefined
  if (error instanceof HelmxError) return `${error.code}: ${error.message}`
  return error instanceof Error ? error.message : String(error)
}

export function bootstrapCleanupError(primaryError: unknown, cleanupErrors: string[]): HelmxError {
  const primary = describeBootstrapFailure(primaryError)
  return new HelmxError(
    'profile_bootstrap_cleanup_failed',
    primary === undefined
      ? `default profile bootstrap committed but staging cleanup failed: ${cleanupErrors.join('; ')}`
      : `default profile bootstrap failed (${primary}) and staging cleanup also failed: ${cleanupErrors.join('; ')}`,
    500,
    { ...(primary === undefined ? {} : { cause: primary }), cleanupErrors },
  )
}

/**
 * Restore both bootstrap targets to their pre-commit snapshot after a failed commit. A rollback that itself
 * fails is reported explicitly with both errors attached — never silently leaves a partial state behind.
 */
async function rollbackBootstrap(
  cause: unknown,
  before: { profile: BootstrapTargetSnapshot; system: BootstrapTargetSnapshot },
  filePath: string,
  systemPath: string,
): Promise<void> {
  try {
    await restoreBootstrapTarget(filePath, before.profile)
    await restoreBootstrapTarget(systemPath, before.system)
  } catch (rollbackError) {
    throw new HelmxError(
      'profile_bootstrap_rollback_failed',
      `default profile bootstrap failed (${describeBootstrapFailure(cause)}) and the rollback to the pre-commit snapshot failed too: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
      500,
      { cause: String(cause), rollbackError: String(rollbackError) },
    )
  }
}

// ---------------------------------------------------------------------------
// Single-source Profile CRUD domain operations: HTTP routes and `core:profiles.*` both reach them
// through the `ProfileCatalogPort` methods below.
// ---------------------------------------------------------------------------

/** Attach `SYSTEM.md` text onto a persisted Profile DTO. */
async function enrichProfileWithSystem(
  store: Pick<ProfileService, 'getSystem'>,
  profile: Profile,
): Promise<Profile> {
  const system = await store.getSystem(profile.id)
  return { ...profile, system }
}

/** Fetch a Profile by ID with its `SYSTEM.md` body (`404 not_found` if absent). */
async function getProfileWithSystem(
  store: Pick<ProfileService, 'get' | 'getSystem'>,
  profileId: string,
): Promise<Profile> {
  const found = await store.get(profileId)
  if (found === undefined) {
    throw new HelmxError('not_found', `profile not found: ${profileId}`, 404, { profileId })
  }
  return enrichProfileWithSystem(store, found)
}

/** Disabled-model preflight for `profile.model` (`provider/modelId` or `tier/<id>`; `409 model_disabled`). */
function assertProfileModelEnabled(
  model: string | undefined,
  assertModelEnabled?: (providerId: string, modelId: string) => void,
): void {
  if (model === undefined || model === '' || assertModelEnabled === undefined) return
  const slash = model.indexOf('/')
  if (slash <= 0 || slash === model.length - 1) return
  assertModelEnabled(model.slice(0, slash), model.slice(slash + 1))
}

function assertStarterModelsEnabled(
  starters: ReadonlyArray<ProfileStarterPrompt> | undefined,
  assertModelEnabled?: (providerId: string, modelId: string) => void,
): void {
  if (starters === undefined || assertModelEnabled === undefined) return
  for (const starter of starters) {
    assertProfileModelEnabled(starter.model, assertModelEnabled)
  }
}

/**
 * Create a Profile via user/action boundary (`POST /api/profiles`, `core:profiles.create`):
 * - Rejects spoofing `managedByPlugin` or overwriting an existing plugin-managed Profile (`403 profile_managed_by_plugin`);
 * - Preflights disabled model bindings before writing (`409 model_disabled`);
 * - Persists, aligns bound conversations, and returns the system-enriched Profile.
 */
async function createManagedGuardedProfile(
  store: Pick<ProfileService, 'get' | 'getSystem' | 'save'>,
  profile: Profile,
  hooks?: Pick<ProfileMutationHooks, 'assertModelEnabled' | 'alignProfileConversations'>,
): Promise<Profile> {
  if (profile.managedByPlugin !== undefined) {
    throw new HelmxError(
      'profile_managed_by_plugin',
      'managedByPlugin is declared by plugin bootstrap and cannot be set via profile create',
      403,
      { profileId: profile.id },
    )
  }
  const existing = await store.get(profile.id)
  if (existing?.managedByPlugin !== undefined) {
    throw new HelmxError(
      'profile_managed_by_plugin',
      `cannot overwrite plugin-managed profile ${profile.id}`,
      403,
      { profileId: profile.id, managedByPlugin: existing.managedByPlugin },
    )
  }
  assertProfileModelEnabled(profile.model, hooks?.assertModelEnabled)
  assertStarterModelsEnabled(profile.starters, hooks?.assertModelEnabled)
  const saved = await store.save(profile)
  await hooks?.alignProfileConversations?.(saved.id)
  return enrichProfileWithSystem(store, saved)
}

/**
 * Full-replace an existing Profile (`PUT /api/profiles/:id`):
 * - Verifies `profile.id` (when provided) matches `profileId` (`400 validation_error`);
 * - Requires Profile existence (`404 not_found`);
 * - Keeps `managedByPlugin` immutable (omission counts as stripping under full-replacement PUT -> `403`);
 * - Preflights disabled models, saves, aligns conversations, and returns the system-enriched Profile.
 */
async function replaceManagedGuardedProfile(
  store: Pick<ProfileService, 'get' | 'getSystem' | 'save'>,
  profileId: string,
  profile: Profile,
  hooks?: Pick<ProfileMutationHooks, 'assertModelEnabled' | 'alignProfileConversations'>,
): Promise<Profile> {
  if (profile.id !== undefined && profile.id !== profileId) {
    throw new HelmxError('validation_error', 'body.id (when provided) must match the path parameter', 400)
  }
  const existing = await store.get(profileId)
  if (existing === undefined) {
    throw new HelmxError('not_found', `profile not found: ${profileId}`, 404, { profileId })
  }
  if (profile.managedByPlugin !== existing.managedByPlugin) {
    throw new HelmxError(
      'profile_managed_by_plugin',
      `profile ${profileId} hosting metadata is declared by a plugin and cannot be set, modified, or removed`,
      403,
      { profileId, managedByPlugin: existing.managedByPlugin },
    )
  }
  assertProfileModelEnabled(profile.model, hooks?.assertModelEnabled)
  assertStarterModelsEnabled(profile.starters, hooks?.assertModelEnabled)
  const saved = await store.save({ ...profile, id: profileId })
  await hooks?.alignProfileConversations?.(saved.id)
  return enrichProfileWithSystem(store, saved)
}

/**
 * Partially update an existing Profile (`core:profiles.update`):
 * - Merges only keys present on `rawInput` onto the current Profile (empty string clears `model` / `thinkingLevel`);
 * - Keeps `managedByPlugin` immutable (explicit mismatch throws `403`; omission preserves existing value);
 * - Rejects updates with zero updatable fields (`400 validation_error`);
 * - Preflights disabled models, saves, aligns conversations, and returns the system-enriched Profile.
 */
async function patchManagedGuardedProfile(
  store: Pick<ProfileService, 'get' | 'getSystem' | 'save'>,
  profileId: string,
  rawInput: Record<string, unknown>,
  parsedPatch: Profile,
  hooks?: Pick<ProfileMutationHooks, 'assertModelEnabled' | 'alignProfileConversations'>,
): Promise<Profile> {
  const existing = await store.get(profileId)
  if (existing === undefined) {
    throw new HelmxError('not_found', `profile not found: ${profileId}`, 404, { profileId })
  }
  if (
    Object.hasOwn(rawInput, 'managedByPlugin') &&
    rawInput['managedByPlugin'] !== existing.managedByPlugin
  ) {
    throw new HelmxError(
      'profile_managed_by_plugin',
      `profile ${profileId} hosting metadata is declared by a plugin and cannot be set, modified, or removed`,
      403,
      { profileId, managedByPlugin: existing.managedByPlugin },
    )
  }
  const updatableKeys = Object.keys(rawInput).filter((k) => k !== 'id' && k !== 'managedByPlugin')
  if (updatableKeys.length === 0) {
    throw new HelmxError('validation_error', 'profile update requires at least one updatable field', 400)
  }
  const merged: Profile = { ...existing, id: profileId }
  if (Object.hasOwn(rawInput, 'name')) merged.name = parsedPatch.name
  if (Object.hasOwn(rawInput, 'model')) {
    if (rawInput['model'] === '') delete merged.model
    else merged.model = parsedPatch.model
  }
  if (Object.hasOwn(rawInput, 'thinkingLevel')) {
    if (rawInput['thinkingLevel'] === '') delete merged.thinkingLevel
    else merged.thinkingLevel = parsedPatch.thinkingLevel
  }
  if (Object.hasOwn(rawInput, 'nodeId')) merged.nodeId = parsedPatch.nodeId
  if (Object.hasOwn(rawInput, 'cwd')) merged.cwd = parsedPatch.cwd
  if (Object.hasOwn(rawInput, 'tags')) merged.tags = parsedPatch.tags
  if (Object.hasOwn(rawInput, 'skills')) merged.skills = parsedPatch.skills
  if (Object.hasOwn(rawInput, 'starters')) merged.starters = parsedPatch.starters
  if (Object.hasOwn(rawInput, 'restrictToCwd')) merged.restrictToCwd = parsedPatch.restrictToCwd
  if (Object.hasOwn(rawInput, 'system')) merged.system = parsedPatch.system
  if (existing.managedByPlugin !== undefined) {
    merged.managedByPlugin = existing.managedByPlugin
  } else {
    delete merged.managedByPlugin
  }
  assertProfileModelEnabled(merged.model, hooks?.assertModelEnabled)
  if (Object.hasOwn(rawInput, 'starters')) {
    assertStarterModelsEnabled(merged.starters, hooks?.assertModelEnabled)
  }
  const saved = await store.save(merged)
  await hooks?.alignProfileConversations?.(saved.id)
  return enrichProfileWithSystem(store, saved)
}

/**
 * Delete a Profile via user/action boundary (`DELETE /api/profiles/:id`, `core:profiles.delete`):
 * - Fast-path in-use check (`409 profile_in_use`);
 * - Blocks deleting the built-in default Profile (`403 profile_default_locked`);
 * - Blocks deleting plugin-managed Profiles (`403 profile_managed_by_plugin`);
 * - Delegates to `store.delete(profileId, { isProfileInUse })` which re-checks bindings right
 *   before removing files (preventing TOCTOU races) and enforces default-profile protection (`403`).
 */
async function deleteManagedGuardedProfile(
  store: Pick<ProfileService, 'get' | 'delete'>,
  profileId: string,
  hooks?: Pick<ProfileMutationHooks, 'isProfileInUse'>,
): Promise<void> {
  if (hooks?.isProfileInUse !== undefined && (await hooks.isProfileInUse(profileId))) {
    throw new HelmxError(
      'profile_in_use',
      `profile ${profileId} is still bound by conversations; unbind before deleting`,
      409,
      { profileId },
    )
  }
  if (profileId === DEFAULT_PROFILE_ID) {
    throw new HelmxError(
      'profile_default_locked',
      `default profile '${DEFAULT_PROFILE_ID}' cannot be deleted`,
      403,
      { profileId },
    )
  }
  const target = await store.get(profileId)
  if (target?.managedByPlugin !== undefined) {
    throw new HelmxError(
      'profile_managed_by_plugin',
      `profile ${profileId} is managed by plugin ${target.managedByPlugin} and cannot be deleted`,
      403,
      { profileId, managedByPlugin: target.managedByPlugin },
    )
  }
  await store.delete(
    profileId,
    hooks?.isProfileInUse !== undefined
      ? { isProfileInUse: async (pid) => Boolean(await hooks.isProfileInUse!(pid)) }
      : undefined,
  )
}
