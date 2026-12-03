/**
 * Platform service ports: the structural contracts through which `@helmx/kernel` consumes
 * platform-owned data services (`~/.helmx` catalog files: profiles, templates, providers,
 * credentials, config, skills). The kernel depends on these ports only — never on a concrete
 * service class — and the composition root (`@helmx/hub`) injects the default implementation
 * (`@helmx/platform`) through `KernelRuntimeOptions.platform`.
 *
 * Design rules:
 * - One small port per capability; the aggregate `PlatformPorts` is a flat bag of those ports,
 *   not a god object (consumers depend on the single port they need).
 * - Ports are consumer-shaped (the methods the kernel actually calls), not implementation-shaped;
 *   platform services satisfy them structurally.
 * - No method is optional on a port: a missing capability must fail explicitly at the boundary
 *   (`platform_unavailable`), never silently degrade.
 */
import type { Profile, PromptTemplate, ProviderConfig, SkillSummary } from './assets.js'
import type { ProfileChangedEvent, TemplatesChangedEvent } from './events.js'
import type { CustomSkillSaveInput, SkillBundleAsset } from './skill-contract.js'

// ---------------------------------------------------------------------------
// Profile (`profiles/<id>/profile.json` + `SYSTEM.md`)
// ---------------------------------------------------------------------------

/** Read-side Profile access consumed by the conversation runtime (inheritance chain, turn context, scoped skills). */
export interface ProfileStorePort {
  /** Read a Profile by id (`undefined` when absent; throws on invalid id or IO failure). */
  get(id: string): Promise<Profile | undefined>
  /** Read `SYSTEM.md` of a Profile (throws `FileNotFoundError` when absent). */
  getSystem(id: string): Promise<string>
  /** Bootstrap the resident default Profile on first startup (existing profiles are returned unchanged). */
  ensureDefault(): Promise<Profile>
  /** Monotonic counter advanced by every mutation or cache invalidation (startup alignment watermark). */
  readonly mutationEpoch: number
  /** Drop cached `profile.json` snapshots (all, or one id) after on-disk changes. */
  invalidateCache(id?: string): void
}

/** Binding re-check dependency before deletion: the host injects a conversation query so deletion
 * closes the race window between a fast-path check, concurrent binding, and disk removal. */
export interface ProfileDeleteDeps {
  isProfileInUse(profileId: string): boolean | Promise<boolean>
}

/** Host-provided policy hooks for user/action Profile mutations (kernel supplies model + conversation alignment). */
export interface ProfileMutationHooks {
  /** Reject disabled models before saving (`409 model_disabled`). */
  readonly assertModelEnabled?: (providerId: string, modelId: string) => void
  /** Re-align bound conversations after saving a Profile. */
  readonly alignProfileConversations?: (profileId: string) => Promise<void> | void
  /** Check whether any conversation still binds the Profile (`409 profile_in_use`). */
  readonly isProfileInUse?: (profileId: string) => Promise<boolean> | boolean
}

type ProfileCreateHooks = Pick<ProfileMutationHooks, 'assertModelEnabled' | 'alignProfileConversations'>

/** Full Profile catalog (HTTP routes, `core:profiles.*` actions, plugin host asset port, Skill Kit import). */
export interface ProfileCatalogPort extends ProfileStorePort {
  list(): Promise<Profile[]>
  /** Create or replace a Profile (plugin bootstrap path; `managedByPlugin` is caller-declared). */
  save(input: unknown): Promise<Profile>
  /** Delete a Profile directory (default Profile protected; optional in-use re-check right before removal). */
  delete(id: string, deps?: ProfileDeleteDeps): Promise<void>
  /** Read a Profile by ID enriched with its `SYSTEM.md` body (`404 not_found` when missing). */
  getEnriched(id: string): Promise<Profile>
  /** User/action Profile creation with `managedByPlugin` guard and disabled-model preflight. */
  createProfile(profile: Profile, hooks?: ProfileCreateHooks): Promise<Profile>
  /** User/action Profile full replacement (`PUT`) with `managedByPlugin` immutability. */
  replaceProfile(profileId: string, profile: Profile, hooks?: ProfileCreateHooks): Promise<Profile>
  /** User/action Profile partial update (`core:profiles.update`) preserving untouched fields. */
  patchProfile(
    profileId: string,
    rawInput: Record<string, unknown>,
    parsedPatch: Profile,
    hooks?: ProfileCreateHooks,
  ): Promise<Profile>
  /** User/action Profile deletion with in-use check, `managedByPlugin` lock, and default lock. */
  deleteProfile(profileId: string, hooks?: Pick<ProfileMutationHooks, 'isProfileInUse'>): Promise<void>
}

// ---------------------------------------------------------------------------
// Skills (`skills/<id>/` bundles) — runtime read side + managed asset sync
// ---------------------------------------------------------------------------

export interface EnsureSkillOptions {
  /**
   * When true, defer sweeping retired same-owner skill directories until the caller invokes
   * `reconcileManagedOwners(...)` after a batch bootstrap finishes (prevents delete+recreate
   * churn when one owner registers multiple skills in sequence).
   */
  deferOwnerReconcile?: boolean
}

/** Skill bundle store consumed by the conversation runtime (scoped skills, turn context, core skill bootstrap). */
export interface SkillStorePort {
  list(): Promise<SkillSummary[]>
  get(skillId: string): Promise<SkillSummary | undefined>
  /** Read one file inside a skill bundle (default `SKILL.md`; traversal and symlink escapes are rejected). */
  readFile(skillId: string, path?: string): Promise<string>
  /** Idempotently materialize a managed (plugin-owned) skill bundle under `skills/<id>/`. */
  ensureSkill(asset: SkillBundleAsset, options?: EnsureSkillOptions): Promise<void>
  /** Remove retired skill directories of the given active owners (disabled owners keep theirs on disk). */
  reconcileManagedOwners(activeOwners: Iterable<string>): Promise<void>
  /** Create or replace a user-authored custom skill bundle (host-governed write path). */
  saveCustomSkill(skillId: string, input: CustomSkillSaveInput): Promise<SkillSummary>
  /** Delete a user-authored custom skill bundle (managed `core:*` bundles are protected). */
  deleteCustomSkill(skillId: string): Promise<void>
}

// ---------------------------------------------------------------------------
// Prompt templates (`templates.json`)
// ---------------------------------------------------------------------------

/** Host-provided policy hook for template saves (kernel supplies the disabled-model check). */
export interface TemplateSaveHooks {
  readonly assertModelEnabled?: (providerId: string, modelId: string) => void
}

export interface TemplateStorePort {
  list(): Promise<PromptTemplate[]>
  get(id: string): Promise<PromptTemplate | undefined>
  /** Create or replace a global prompt template by id (atomic write + `templates.changed`). */
  save(id: string, input: unknown, hooks?: TemplateSaveHooks): Promise<PromptTemplate>
  /** Delete a global prompt template by id (`404 not_found` when absent). */
  delete(id: string): Promise<void>
}

// ---------------------------------------------------------------------------
// Model gateway catalog (`providers.json`) and credentials (`credentials.json`)
// ---------------------------------------------------------------------------

/** Custom model gateway manifest. Never carries secrets: API keys live exclusively in the credential store. */
export interface ProviderCatalogPort {
  list(): Promise<ProviderConfig[]>
  get(id: string): Promise<ProviderConfig | undefined>
  /** Full save (validates every entry before writing atomically). */
  save(providers: ProviderConfig[]): Promise<ProviderConfig[]>
  /** Delete a single gateway; throws if not found. */
  delete(id: string): Promise<void>
}

/** Model API keys + plugin secrets. `get`/`listAll` return plaintext and are restricted to trusted in-process callers. */
export interface CredentialStorePort {
  /** Configured provider API key ids (never secret values). */
  list(): Promise<string[]>
  /** All provider API keys in a single read (warms the model registry key cache). */
  listAll(): Promise<Record<string, string>>
  get(providerId: string): Promise<string | undefined>
  /** Set a provider API key (atomic 0600 write). */
  set(providerId: string, value: string): Promise<void>
  /** Delete a provider API key; throws `FileNotFoundError` when absent. */
  delete(providerId: string): Promise<void>
  /** Snapshot of every plugin's secret bucket (`pluginId -> key -> value`). */
  listPluginSecrets(): Promise<Record<string, Record<string, string>>>
  getPluginSecret(pluginId: string, key: string): Promise<string | undefined>
  setPluginSecret(pluginId: string, key: string, value: string): Promise<void>
  deletePluginSecret(pluginId: string, key: string): Promise<void>
  deletePluginSecrets(pluginId: string): Promise<void>
}

// ---------------------------------------------------------------------------
// Global config (`config.json`)
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>

/** Read-modify-write access to `config.json` (model defaults, plugin config/enabled state, node tokens). */
export interface ConfigStorePort {
  /** Current config (`{}` when missing; corrupt JSON throws explicitly). */
  get(): Promise<Json>
  /** Shallow-merge patch or in-lock read-modify-write callback; returns the next persisted value. */
  update(patch: Json | ((current: Json) => Json)): Promise<Json>
  /** In-lock read-modify-write: `mutate` runs synchronously against the freshest disk state. */
  updateBy(mutate: (current: Json) => Json): Promise<Json>
  /** Invalidate derived caches after external edits/deletes of `config.json`. */
  invalidateCache(): Promise<void>
}

// ---------------------------------------------------------------------------
// Aggregate injected into the kernel
// ---------------------------------------------------------------------------

/** Platform services the kernel runtime requires. Assembled by the composition root; never constructed by the kernel. */
export interface PlatformPorts {
  readonly profiles: ProfileCatalogPort
  readonly templates: TemplateStorePort
  readonly providers: ProviderCatalogPort
  readonly credentials: CredentialStorePort
}

/** Change events platform services publish through the kernel event bus after successful mutations. */
export type PlatformChangeEvent = ProfileChangedEvent | TemplatesChangedEvent

/** Kernel-owned mechanism facts handed to the platform factory at boot. */
export interface PlatformHostPorts {
  /** Resolved data directory (single source: the kernel owns storage location resolution). */
  readonly dataDir: string
  /** Publish a platform catalog change (`profile.changed` / `templates.changed`) on the kernel event bus. */
  publish(type: PlatformChangeEvent['type'], payload: PlatformChangeEvent): unknown
  /** Reject writes while the kernel is closing or in fatal storage state. */
  assertWritable(): void
}

/** Platform factory: the composition root supplies it; the kernel invokes it once during boot. */
export type PlatformFactory = (host: PlatformHostPorts) => PlatformPorts
