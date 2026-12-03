/**
 * @helmx/kernel service layer unified exports: durable storage helpers, secrets, skill kits,
 * and conversation artifacts. The `config.json` file mechanism (lock, atomic write,
 * write generations) lives in `@helmx/env-io` (`JsonConfigFile`) and reaches kernel consumers
 * through the `ConfigStorePort` / `ModelDefaultsStore` ports. Platform-owned catalogs (profiles,
 * templates, skills, model gateways, credentials) live in `@helmx/platform` and reach the kernel
 * through its consumer-side platform ports (`src/platform-ports.ts`); the kernel holds no skill
 * store of its own.
 */
export {
  resolveDataDir,
  ensureDataDir,
} from './paths.js'

export {
  SecretStash,
  REDACTED_MARKER,
} from './secret-stash.js'

export {
  KitSyncService,
  canonicalKitJson,
  computeKitDigest,
  normalizeKitText,
  type KitScopedSkillsPort,
  type KitSyncServiceDeps,
  type StandalonePluginBundleOptions,
  type StandalonePluginBundleResult,
} from './kit-sync-service.js'

export {
  AssetWatcher,
} from './watcher.js'

export {
  AuthService,
  AuthAlreadyConfiguredError,
  InvalidCredentialsError,
  WeakPasswordError,
  type VerifiedTokenAuth,
} from './auth.js'

export {
  BINARY_MIME,
  isTextMime,
  detectMimeByExtension,
  detectWorkspaceFileMime,
} from './file-mime.js'

export {
  ArtifactService,
  InMemoryArtifactRepository,
  MAX_ARTIFACT_BYTES,
  formatArtifactSpillMarker,
  sanitizeUploadFilename,
  type ArtifactKind,
  type ArtifactMetadata,
} from './artifacts.js'
// Binary artifact reads go through ArtifactService.readBuffer (used by the HTTP layer to transfer raw bytes),
// sharing the same source and validation as readContent (resolveStoredPath prevents arbitrary reads via forged metadata).
