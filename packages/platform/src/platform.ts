/**
 * `@helmx/platform` default platform services: the real implementations of the kernel-facing
 * platform ports (`@helmx/protocol` `PlatformPorts`). The composition root (`@helmx/hub`)
 * passes `createPlatform` to `KernelRuntime.open({ platform })`; the kernel invokes it once
 * during boot with its own mechanism facts (data directory, event bus publish, writability guard).
 *
 * Every service writes only under the kernel-resolved `dataDir` and never imports kernel code:
 * the dependency direction is `@helmx/protocol` + `@helmx/env-io` <- `@helmx/platform`.
 */
import type { PlatformHostPorts, PlatformPorts } from '@helmx/protocol'
import { CredentialService } from './credentials.js'
import { ProfileService } from './profile-service.js'
import { ProviderService } from './providers.js'
import { TemplateService } from './template-service.js'

export {
  CredentialService,
  credentialsPath,
} from './credentials.js'
export {
  ProfileService,
  SYSTEM_DEFAULT,
  type ProfileServiceEvents,
} from './profile-service.js'
export { ProviderService, type ProviderConfig } from './providers.js'
export {
  TemplateService,
  type TemplateSaveHooks,
  type TemplateServiceEvents,
} from './template-service.js'

/** Assemble the default platform services bound to the kernel-owned data directory and host ports. */
/** Assemble the default platform services bound to the kernel-owned data directory and host ports. */
export function createPlatform(host: PlatformHostPorts): PlatformPorts {
  const writable = { assertWritable: () => host.assertWritable() }
  return {
    profiles: new ProfileService(host.dataDir, { publish: (type, payload) => host.publish(type, payload) }, writable),
    templates: new TemplateService(host.dataDir, { publish: (type, payload) => host.publish(type, payload) }, writable),
    providers: new ProviderService(host.dataDir),
    credentials: new CredentialService(host.dataDir),
  }
}
