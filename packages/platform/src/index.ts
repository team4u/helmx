/**
 * `@helmx/platform`: default platform services (profiles, prompt templates, skills, model gateway catalog,
 * credentials, single-user account, node join-token credentials) consumed by `@helmx/kernel` through its
 * consumer-side platform ports (the structural fit is checked at the Hub composition root). Assembled by the
 * composition root (`@helmx/hub`) via `createPlatform`.
 */
export {
  AccountService,
  createPlatform,
  CredentialService,
  credentialsPath,
  defaultExternalSkillRoots,
  NodeTokenService,
  ProfileService,
  SYSTEM_DEFAULT,
  ProviderService,
  SkillService,
  type NodeTokenConfigPort,
  type NodeTokenServiceOptions,
  TemplateService,
  WriteGuard,
  type CustomSkillSaveInput,
  type EnsureSkillOptions,
  type PlatformHost,
  type PlatformModelSource,
  type PlatformWriteOptions,
  type ProfileDeleteDeps,
  type ProfileMutationHooks,
  type ProfileServiceEvents,
  type ProviderConfig,
  type SkillBundleAsset,
  type SkillSummary,
  type TemplateSaveHooks,
  type TemplateServiceEvents,
} from './platform.js'
