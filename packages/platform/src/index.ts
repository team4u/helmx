/**
 * @helmx/platform: default platform services (profiles, prompt templates, model gateway catalog,
 * credentials) consumed by `@helmx/kernel` through the structural ports in `@helmx/protocol`.
 * Assembled by the composition root (`@helmx/hub`) via `createPlatform`.
 */
export {
  createPlatform,
  CredentialService,
  credentialsPath,
  ProfileService,
  SYSTEM_DEFAULT,
  ProviderService,
  TemplateService,
  type ProfileServiceEvents,
  type ProviderConfig,
  type TemplateSaveHooks,
  type TemplateServiceEvents,
} from './platform.js'
