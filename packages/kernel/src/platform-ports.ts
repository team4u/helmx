/**
 * Platform ports: the narrow, consumer-defined contracts through which `@helmx/kernel` consumes
 * platform-owned data services (`~/.helmx` catalogs). The kernel depends on these ports only — never on
 * a concrete platform service class — and the composition root (`@helmx/hub`) injects the default
 * implementation (`@helmx/platform`) through `KernelRuntimeOptions.platform`.
 *
 * Design rules (see `docs/architecture/overview.md` §3.1):
 * - The implementation satisfies these ports structurally. ResourceAccessPort is shared through
 *   `@helmx/protocol` so consumers use the same resource identity and access contract.
 * - One narrow port per consumer: the session runtime (conversation / turn / skills / model catalog)
 *   sees readers only (`ProfileReader`, `SkillReader`, `ManagedSkillStore`, `ModelSource`,
 *   `ModelDefaultsStore`, `ProcessTokenIssuer`); catalog CRUD (`ProfileCatalogPort`, `TemplateStorePort`,
 *   `SkillStorePort`, `ProviderCatalogPort`, `ProviderKeyStore`) backs only the HTTP routes / `core:*` actions /
 *   plugin host asset port that the kernel still hosts pending the Hub-registration stage; the node control
 *   plane consumes node join-token credentials through `NodeCredentialPort` only.
 *   Config stores and secret management never reach the session runtime.
 *   The single-user account policy (`AccountPort`: public `auth.*` routes + HTTP bearer gate) is platform-owned
 *   and knows persisted account tokens only; managed process tokens stay with the kernel's `ProcessTokenAuthority`.
 * - No method on a port is optional: a missing capability fails explicitly (`platform_unavailable`),
 *   never silently degrades.
 */
import type {
  CustomSkillSaveInput,
  EnsureSkillOptions,
  MaybePromise,
  ProcessTokenScope,
  Profile,
  ProfileChangedEvent,
  PromptTemplate,
  ProviderConfig,
  ResourceAccessPort,
  ResourceRef,
  SkillBundleAsset,
  SkillScanIssue,
  SkillSummary,
  TemplatesChangedEvent,
} from '@helmx/protocol'

export type { EnsureSkillOptions }

type Json = Record<string, unknown>

// ---------------------------------------------------------------------------
// Session runtime readers
// ---------------------------------------------------------------------------

/** Profile read access for the conversation runtime (inheritance chain, turn context, scoped skills, cwd guard). */
export interface ProfileReader {
  /** Prevent deletion while resolving and registering a conversation's profile. */
  reserveBinding(id: string): Disposable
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

export interface HubSkillCandidate {
  summary: SkillSummary
  directory: string
  text: string
  readFile(path?: string): string
  listReferences(): string[]
}

type HubSkillScanItem = HubSkillCandidate | SkillScanIssue

/** Skill bundle read access for the conversation runtime (scoped skills, turn context, `load_skill`). */
export interface SkillReader {
  list(): Promise<SkillSummary[]>
  get(skillId: string): Promise<SkillSummary | undefined>
  dataSkillRoot(): string | undefined
  scanDataSkills(isActive: (owner: string) => boolean): {
    root?: string; managed: HubSkillScanItem[]; custom: HubSkillScanItem[]; blockedDirectories: string[]; unavailableManagedIds: Set<string>; inactive: Map<string, string>
  }
  scanExternalSkills(excludeRoots?: readonly string[]): HubSkillScanItem[]
  /** Read one file inside a skill bundle (default `SKILL.md`; traversal and symlink escapes are rejected). */
  readFile(skillId: string, path?: string): Promise<string>
}

/** Managed (plugin-owned / `core:*`) skill bundle synchronization for the runtime and plugin bootstrap. */
export interface ManagedSkillStore {
  /** Idempotently materialize a managed skill bundle under `skills/<id>/`. */
  ensureSkill(asset: SkillBundleAsset, options?: EnsureSkillOptions): Promise<void>
  /** Remove retired skill directories of the given active owners (disabled owners keep theirs on disk). */
  reconcileManagedOwners(activeOwners: Iterable<string>): Promise<void>
  forgetManagedOwner(owner: string): void
}

/** Model catalog data source for boot (API key warm-up) and `ModelRegistry` rebuilds; the registry itself (Harness
 * hot-swap, tier resolution, runtime provider in-flight accounting, conversation alignment) stays in the kernel. */
export interface ModelSource {
  listProviderConfigs(): Promise<ProviderConfig[]>
  getProviderConfig(id: string): Promise<ProviderConfig | undefined>
  /** All provider API keys in one read (plaintext; trusted in-process callers only). */
  listApiKeys(): Promise<Record<string, string>>
}

/**
 * Single-user account policy (`config.json.auth`: scrypt password + SHA-256 token digests) behind the public
 * `auth.status` / `auth.setup` / `auth.login` routes and the HTTP bearer gate. Persisted account tokens only;
 * never mixed with managed process tokens (`ProcessTokenAuthority`, kernel-owned). The implementation shares the
 * kernel's `config.json` through the `@helmx/env-io` `JsonConfigFile` mechanism (same locks, same write
 * generation), so the kernel needs no invalidation bridge for it.
 */
export interface AccountPort {
  /** Whether initial setup has been completed. */
  status(): Promise<{ configured: boolean }>
  /** Initial admin password setup and token issuance; rejects explicitly if already configured (never overwrites silently). */
  setup(password: string): Promise<{ token: string }>
  /** Password login: issues a new token after verification (retains older tokens for multi-client sessions). */
  login(password: string): Promise<{ token: string }>
  /** Verify a persisted account token by constant-time digest comparison (`false` when invalid or unconfigured). */
  verifyToken(token: string): Promise<boolean>
}

/** `config.json` model defaults (model / thinking level / compaction / per-model thinking / disabled models). */
export interface ModelDefaultsStore {
  get(): Promise<Json>
  /** In-lock read-modify-write: `mutate` runs synchronously against the freshest disk state. */
  updateBy(mutate: (current: Json) => Json): Promise<Json>
}

export interface ProcessTokenHandle {
  readonly token: string
  tokenForScope(scope: ProcessTokenScope): string
  dispose(): void
}

/** Managed in-process token issuance for the kernel's own child processes (verification lives with the authority). */
export interface ProcessTokenIssuer {
  createProcessToken(): ProcessTokenHandle
}

/**
 * `config.json` read-modify-write for kernel-internal consumers: the PluginHost config mirror, the external
 * plugin management context (`PluginPackagesConfigPort`), the model defaults and the asset reloader. Satisfied by
 * `@helmx/env-io` `JsonConfigFile` bound to `<dataDir>/config.json` at assembly; consumers never see the mechanism.
 */
export interface ConfigStorePort {
  /** Current config (`{}` when missing; corrupt JSON throws explicitly). */
  get(): Promise<Json>
  /** Shallow-merge patch or in-lock read-modify-write callback; returns the next persisted value. */
  update(patch: Json | ((current: Json) => Json)): Promise<Json>
  /** In-lock read-modify-write: `mutate` runs synchronously against the freshest disk state. */
  updateBy(mutate: (current: Json) => Json, options?: { beforeRename?: () => void }): Promise<Json>
  /** Invalidate derived caches after external edits/deletes of `config.json`. */
  invalidateCache(): Promise<void>
}

/** Plugin-private secrets (`credentials.json` `pluginSecrets`) for the plugin host `ctx.host.secrets` port and config mirror. */
export interface PluginSecretStore {
  /** Snapshot of every plugin's secret bucket (`pluginId -> key -> value`); plaintext, in-process callers only. */
  listPluginSecrets(): Promise<Record<string, Record<string, string>>>
  getPluginSecret(pluginId: string, key: string): Promise<string | undefined>
  setPluginSecret(pluginId: string, key: string, value: string, assertBeforeCommit?: () => void): Promise<void>
  deletePluginSecret(pluginId: string, key: string, assertBeforeCommit?: () => void): Promise<void>
  deletePluginSecrets(pluginId: string): Promise<void>
}

// ---------------------------------------------------------------------------
// Node control plane
// ---------------------------------------------------------------------------

/**
 * Node credential table for the node control plane (`config.json.nodes`: nodeId -> sha256(token)) and the
 * EnvFabric fail-closed authenticator. Issue / remove persist the candidate table before committing memory and
 * run the caller's commit hooks inside the serialized mutation, so a token rotation severs the active connection
 * in the same critical section that swaps the digest (an in-flight registration with the old token is then
 * rejected as superseded). The kernel never generates secrets or touches `config.json.nodes` itself: the plaintext
 * token is handed to the caller exactly once (connect guide) and the raw-secret lifecycle stays with the platform.
 * Account tokens (`config.json.auth`) and process tokens are separate credential domains.
 */
export interface NodeCredentialPort {
  /** Load the persisted table; a malformed `config.json.nodes` throws `config_corrupt` explicitly. */
  load(): Promise<void>
  has(nodeId: string): boolean
  /** Digest of a registered node, `undefined` when unregistered (fail-closed authentication). */
  digestOf(nodeId: string): string | undefined
  nodeIds(): IterableIterator<string>
  /** Validate writability and the nodeId constraints of an issuance (`cannot_issue_local` / `validation_error`). */
  assertIssuableNodeId(nodeId: string): void
  /** Issue or rotate a node token atomically; `afterCommit` runs inside the serialized mutation once the new digest is live. */
  issueToken<T>(nodeId: string, afterCommit: (issued: { token: string; createdAt: number }) => T): Promise<T>
  /** Bind a device-prepared identity. Retrying the current digest leaves a live connection intact. */
  bindDigest(nodeId: string, digest: string, afterChange: () => void): Promise<boolean>
  /** Remove a node credential atomically; hooks run inside the serialized mutation once the removal is live. */
  removeToken(
    nodeId: string,
    hooks: { readonly beforeRelease: () => void; readonly afterRelease: () => void },
  ): Promise<void>
  /** Drain in-flight mutations and release the plaintext redaction registrations. */
  dispose(): Promise<void>
}

// ---------------------------------------------------------------------------
// Catalog adapters hosted by the kernel pending the Hub-registration stage
// (HTTP routes, `core:*` actions, plugin host asset port). Every port below is satisfied
// by `@helmx/platform`; the kernel never holds a concrete platform service class.
// ---------------------------------------------------------------------------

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

/** Full Profile catalog for the kernel-hosted adapters; `core:profiles.*` and `/api/profiles*` share these operations. */
export interface ProfileCatalogPort extends ProfileReader {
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

/** Skill store as seen by `core:skills.*` and `/api/skills*`: reads, managed bundle sync, and host-governed
 * custom skill authoring (`@helmx/platform` SkillService satisfies it structurally). */
export interface SkillStorePort extends SkillReader, ManagedSkillStore {
  /** Create or replace a user-authored custom skill bundle (managed `core:*` bundles are protected). */
  saveCustomSkill(skillId: string, input: CustomSkillSaveInput): Promise<SkillSummary>
  /** Delete a user-authored custom skill bundle (managed `core:*` bundles are protected). */
  deleteCustomSkill(skillId: string): Promise<void>
}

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

/** Custom model gateway manifest (`providers.json`) for `/api/providers` and `core:providers.*`. Never carries secrets. */
export interface ProviderCatalogPort {
  list(): Promise<ProviderConfig[]>
  get(id: string): Promise<ProviderConfig | undefined>
  /** Full save (validates every entry before writing atomically). */
  save(providers: ProviderConfig[]): Promise<ProviderConfig[]>
  /** Delete a single gateway; throws if not found. */
  delete(id: string): Promise<void>
}

/** Provider API keys for `/api/credentials*` (ids only over HTTP; plaintext restricted to trusted in-process callers). */
export interface ProviderKeyStore {
  /** Configured provider API key ids (never secret values). */
  list(): Promise<string[]>
  /** All provider API keys in a single read. */
  listAll(): Promise<Record<string, string>>
  get(providerId: string): Promise<string | undefined>
  /** Set a provider API key (atomic 0600 write). */
  set(providerId: string, value: string): Promise<void>
  /** Delete a provider API key; throws `FileNotFoundError` when absent. */
  delete(providerId: string): Promise<void>
}

// ---------------------------------------------------------------------------
// Factory injected into the kernel
// ---------------------------------------------------------------------------

/** Change events platform services publish through the kernel event bus after successful mutations. */
export type PlatformChangeEvent = ProfileChangedEvent | TemplatesChangedEvent

/** Kernel-owned mechanism facts handed to the platform factory at boot. */
export interface PlatformHostPorts {
  /** Resolved data directory (single source: the kernel owns storage location resolution). */
  readonly dataDir: string
  /** Machine-level shared skill roots the platform skill store scans read-only (`KernelRuntimeOptions.externalSkillRoots`;
   * `[]` when the caller declared none — the kernel carries no `~/.agents/skills` policy of its own). */
  readonly externalSkillRoots: readonly string[]
  /** Publish a platform catalog change (`profile.changed` / `templates.changed`) on the kernel event bus. */
  publish(type: PlatformChangeEvent['type'], payload: PlatformChangeEvent): unknown
  /** Reject writes while the kernel is closing or in fatal storage state. */
  assertWritable(): void
  /** Register a plaintext secret (node join tokens) in the kernel's global outbound redaction; returns its disposer. */
  addRedaction(secret: string): () => void
}

export interface StorageEncryptionPort {
  seal(plaintext: string, binding: readonly string[]): string
  open(ciphertext: string, binding: readonly string[]): string
}

/** Narrow platform capabilities the kernel consumes; assembled once by the composition root's factory and
 *  handed to specific consumers at assembly time (never exposed as a runtime-wide lookup surface). */
export interface PlatformServices {
  readonly resourceAccess: ResourceAccessPort & {
    /** One immutable policy for a collection scan. Check revision again before delivery. */
    readView(subjects: readonly string[]): {
      readonly revision: number
      readonly unrestricted: boolean
      canRead(chain: readonly ResourceRef[]): boolean
    }
  }
  readonly encryption: StorageEncryptionPort
  readonly profiles: ProfileCatalogPort
  readonly templates: TemplateStorePort
  readonly skills: SkillStorePort
  readonly gateways: ProviderCatalogPort
  readonly providerKeys: ProviderKeyStore
  readonly pluginSecrets: PluginSecretStore
  readonly accounts: AccountPort & { dispose(): void }
  readonly modelSource: ModelSource
  /** Node join-token credentials for the node control plane and the EnvFabric authenticator. */
  readonly nodeCredentials: NodeCredentialPort
}

/**
 * Platform factory: the composition root supplies it; the kernel awaits it once during boot before any
 * runtime assembly. An async factory is a hard barrier — nothing is bound and no boot write happens until it
 * resolves — so factories that must probe or seed can do so deterministically inside the unbound window.
 */
export type PlatformFactory = (host: PlatformHostPorts) => MaybePromise<PlatformServices>
