/**
 * @helmx/kernel service layer unified exports: file assets, authentication, secrets, credentials, and artifacts.
 * Consumers (PluginHost / HTTP / CLI) must import from here instead of deep submodule paths.
 */
export {
  resolveDataDir,
  ensureDataDir,
} from './paths.js'

export {
  FileNotFoundError,
  FileParseError,
  atomicWriteFile,
  atomicWriteFileSync,
  atomicWriteJson,
  type AtomicWriteOptions,
  readTextFile,
  readJsonFile,
  readJsonFileOptional,
  copyFilePrivate,
  isPrivateMode,
} from './atomic-file.js'

export { ConfigService } from './config.js'

export { withFileLock, withProcessFileLock } from './file-lock.js'

export {
  SecretStash,
  REDACTED_MARKER,
} from './secret-stash.js'

export {
  ProfileService,
  DEFAULT_PROFILE_ID,
  SYSTEM_DEFAULT,
  validateProfileInput,
  type Profile,
} from './profile-service.js'

export {
  TemplateService,
  validatePromptTemplate,
  type PromptTemplate,
  type TemplateSaveHooks,
  type TemplateServiceEvents,
} from './template-service.js'

export {
  SkillService,
  MAX_SKILL_FILE_BYTES,
  MAX_CUSTOM_SKILL_REFERENCES,
  parseSkillFrontmatter,
  assertSkillId,
  defaultExternalSkillRoots,
  type SkillSummary,
  type BuiltinSkillAsset,
  type CustomSkillSaveInput,
} from './skill-service.js'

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
  type ProcessTokenHandle,
  type VerifiedTokenAuth,
} from './auth.js'

export {
  CredentialService,
  credentialsPath,
} from './credentials.js'

export {
  ProviderService,
  type ProviderConfig,
} from './providers.js'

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
