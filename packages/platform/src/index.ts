/**
 * `@helmx/platform`: default platform services (profiles, prompt templates, model gateway catalog,
 * credentials, single-user account, node join-token credentials) consumed by `@helmx/kernel` through its
 * consumer-side platform ports (the structural fit is checked at the Hub composition root). Assembled by the
 * composition root (`@helmx/hub`) via `createPlatform`.
 */
export {
  AccountService,
  createPlatform,
  CredentialService,
  credentialsPath,
  NodeTokenService,
  ProfileService,
  SYSTEM_DEFAULT,
  ProviderService,
  type NodeTokenConfigPort,
  type NodeTokenServiceOptions,
  type ProfileDeleteDeps,
  type ProfileMutationHooks,
  TemplateService,
  WriteGuard,
  type PlatformHost,
  type PlatformModelSource,
  type PlatformWriteOptions,
  type ProfileServiceEvents,
  type ProviderConfig,
  type TemplateSaveHooks,
  type TemplateServiceEvents,
} from './platform.js'
